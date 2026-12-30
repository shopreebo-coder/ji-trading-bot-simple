"use strict";

const { calculateGrossExposurePercent, DurableEquityBaselineStore } = require("./account-risk-metrics");
const { calculateForexRiskPercent } = require("./forex-risk-calculator");

function utcDayAndStart(nowMs) {
  const date = new Date(nowMs);
  return {
    utcDay: date.toISOString().slice(0, 10),
    dayStart: `${date.toISOString().slice(0, 10)}T00:00:00.000Z`,
  };
}

/**
 * Composes durable equity baselines and gross FX exposure into the exact
 * getRiskMetrics contract consumed by Live Execution. The market-data and
 * day-start-baseline providers are explicit trust boundaries: this module
 * validates their identity, timestamps and values, but does not invent data.
 */
function createAccountRiskMetricsProvider({
  db,
  getRiskMarketData,
  getVerifiedDayStartBaseline,
  clock = () => Date.now(),
  maxQuoteAgeMs = 15_000,
  maxAccountStateAgeMs = 15_000,
}) {
  if (typeof getRiskMarketData !== "function" || typeof getVerifiedDayStartBaseline !== "function") {
    throw new TypeError("account_risk_provider_dependencies_required");
  }
  if (!Number.isInteger(maxAccountStateAgeMs) || maxAccountStateAgeMs < 0 ||
      !Number.isInteger(maxQuoteAgeMs) || maxQuoteAgeMs < 0) {
    throw new TypeError("account_risk_freshness_limits_invalid");
  }
  const baselineStore = new DurableEquityBaselineStore({ db });
  let migrated = false;

  return {
    async migrate() {
      await baselineStore.migrate();
      migrated = true;
      return true;
    },

    async getRiskMetrics({ accountState, accountStateVersion, sourceSnapshotHash, environment, command }) {
      if (!migrated) throw new Error("account_risk_provider_not_migrated");
      if (!accountState || typeof accountState !== "object" ||
          typeof accountState.accountId !== "string" || !accountState.accountId ||
          typeof accountState.currency !== "string" ||
          !Number.isFinite(accountState.equity) || accountState.equity <= 0 ||
          !Array.isArray(accountState.positions) ||
          typeof accountStateVersion !== "string" || !accountStateVersion ||
          typeof sourceSnapshotHash !== "string" || !sourceSnapshotHash) {
        throw new Error("account_risk_snapshot_invalid");
      }
      const nowMs = clock();
      const accountObservedAt = Date.parse(accountState.observedAt || "");
      if (!Number.isFinite(accountObservedAt) || nowMs - accountObservedAt > maxAccountStateAgeMs || accountObservedAt - nowMs > 5_000) {
        throw new Error("risk_account_snapshot_stale_or_invalid");
      }
      const observedAt = new Date(nowMs).toISOString();
      const { utcDay, dayStart } = utcDayAndStart(nowMs);

      // Validate snapshot identity first. All derived risk calculations must
      // also succeed before any durable baseline/high-water mutation occurs.
      const marketData = await getRiskMarketData({
        accountState, accountStateVersion, sourceSnapshotHash, environment,
        proposedSymbol: command?.action === "OPEN" ? command.symbol : undefined,
      });
      if (!marketData || marketData.available !== true ||
          marketData.sourceSnapshotHash !== sourceSnapshotHash ||
          marketData.accountStateVersion !== accountStateVersion ||
          !marketData.markets || typeof marketData.markets !== "object" ||
          !marketData.conversionRates || typeof marketData.conversionRates !== "object") {
        throw new Error("risk_market_data_unavailable_or_unbound");
      }

      const exposure = calculateGrossExposurePercent({
        positions: accountState.positions.map(position => ({
          symbol: position.symbol,
          side: position.side,
          units: position.units,
        })),
        markets: marketData.markets,
        accountCurrency: accountState.currency,
        equity: accountState.equity,
        conversionRates: marketData.conversionRates,
        nowMs,
        maxQuoteAgeMs,
      });
      let proposedTradeRiskPercent;
      if (command?.action === "OPEN") {
        const quote = marketData.markets?.[command.symbol];
        if (!quote || !["BUY", "SELL"].includes(command.side)) throw new Error("risk_proposed_trade_quote_unavailable");
        proposedTradeRiskPercent = calculateForexRiskPercent({
          symbol: command.symbol,
          side: command.side,
          units: command.units,
          entryPrice: command.side === "BUY" ? quote.ask : quote.bid,
          stopLoss: command.stopLoss,
          equity: accountState.equity,
          accountCurrency: accountState.currency,
          conversionRates: marketData.conversionRates,
          nowMs,
          maxConversionAgeMs: maxQuoteAgeMs,
        }).riskPercent;
      }


      let baseline;
      try {
        baseline = await baselineStore.observeEquity({
          accountId: accountState.accountId, utcDay, equity: accountState.equity, observedAt,
        });
      } catch (error) {
        if (error.message !== "risk_day_baseline_missing") throw error;
        const verified = await getVerifiedDayStartBaseline({
          accountId: accountState.accountId, utcDay, requiredObservedAt: dayStart, environment,
        });
        const baselineTime = Date.parse(verified?.observedAt || "");
        if (!verified || verified.accountId !== accountState.accountId ||
            !Number.isFinite(verified.equity) || verified.equity <= 0 ||
            !Number.isFinite(baselineTime) || new Date(baselineTime).toISOString() !== dayStart) {
          throw new Error("risk_verified_day_start_baseline_unavailable");
        }
        await baselineStore.establishDayBaseline({
          accountId: accountState.accountId, utcDay, dayStartEquity: verified.equity,
          observedAt: verified.observedAt,
        });
        baseline = await baselineStore.observeEquity({
          accountId: accountState.accountId, utcDay, equity: accountState.equity, observedAt,
        });
      }
      return Object.freeze({
        available: true,
        accountStateVersion,
        sourceSnapshotHash,
        observedAt,
        dailyLossPercent: baseline.dailyLossPercent,
        drawdownPercent: baseline.drawdownPercent,
        grossExposurePercent: exposure.grossExposurePercent,
        grossNotionalAccountCurrency: exposure.grossNotionalAccountCurrency,
        ...(proposedTradeRiskPercent == null ? {} : { proposedTradeRiskPercent }),
        accountCurrency: accountState.currency,
        baseline: Object.freeze({ dayStartEquity: baseline.dayStartEquity, highWaterEquity: baseline.highWaterEquity }),
      });
    },
  };
}

module.exports = { createAccountRiskMetricsProvider, utcDayAndStart };
