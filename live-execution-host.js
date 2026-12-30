"use strict";

// Execution boundary owned by FOREX ENGINE PRO's Live process.
// The mandatory central AI CORE supplies commands; broker credentials and HTTP stay in Live.
const { DurableCommandLedger } = require("../execution/durable-command-ledger");
const { CommandDispatcher } = require("../execution/command-dispatcher");
const { validateTradeSafety } = require("../execution/trade-safety-validator");

function createLiveExecutionHost({
  db,
  brokerPort,
  getCurrentState,
  getSafetyPolicy,
  getRiskMetrics,
  maxRiskMetricsAgeMs = 15_000,
  maxDeclaredRiskDeviationPercentPoints = 0.02,
  recordEvent,
  beforeExecute = null,
  afterExecute = null,
  onExecutionError = null,
  executionEnabled = false,
  allowLive = false,
}) {
  if (typeof getCurrentState !== "function" || typeof getSafetyPolicy !== "function" ||
      typeof getRiskMetrics !== "function" || typeof recordEvent !== "function") {
    throw new TypeError("live_execution_host_dependencies_required");
  }
  if (!brokerPort || typeof brokerPort.execute !== "function" || !["practice", "live"].includes(brokerPort.environment)) throw new Error("live_owned_oanda_broker_port_required");
  if (executionEnabled !== true) {
    // Keep the single AI Core decision loop available for observation, but
    // refuse every command before the broker boundary until explicit approval.
    return {
      environment: brokerPort.environment,
      executionEnabled: false,
      dispatcher: {
        async dispatch(command) {
          return { status: "REJECTED", reason: "execution_not_explicitly_approved", commandId: command?.commandId || null };
        },
      },
      getUnresolvedCommandCount: () => 0,
      async migrate() { return true; },
    };
  }
  const isPractice = brokerPort.environment === "practice";
  const isLive = brokerPort.environment === "live";
  if (isLive && allowLive !== true) throw new Error("oanda_live_environment_requires_separate_explicit_approval");

  const ledger = new DurableCommandLedger({ db });
  // Convert the snapshot-provider envelope into the validator's canonical
  // shape. Only map facts that are explicitly present in the OANDA snapshot;
  // daily loss, drawdown and gross exposure remain unknown until supplied by
  // a separately trusted, version-bound risk-metrics provider.
  const canonicalizeState = (state) => {
    if (!state || typeof state !== "object") return state;
    if (!state.accountState || typeof state.accountState !== "object") return state;
    const snapshot = state.accountState;
    const account = {
      ...(snapshot.equity == null ? {} : { equity: snapshot.equity }),
      ...(snapshot.marginAvailable == null ? {} : { marginAvailable: snapshot.marginAvailable }),
      openPositions: Array.isArray(snapshot.positions) ? snapshot.positions.length : undefined,
      ...(Number.isInteger(state.dailyTradeCount) ? { dailyTrades: state.dailyTradeCount } : {}),
    };
    return {
      ...state,
      account,
      positions: Array.isArray(snapshot.positions) ? snapshot.positions : [],
      market: state.market,
    };
  };
  const validateSafety = async (command, rawState) => {
    if (command?.action === "PARTIAL_CLOSE") return { allowed: false, reason: "partial_close_requires_durable_partial_recovery" };
    const state = canonicalizeState(rawState);
    if (command?.action === "OPEN") {
      let metrics;
      try {
        metrics = await getRiskMetrics({
          accountState: rawState?.accountState || rawState?.account,
          accountStateVersion: rawState?.accountStateVersion,
          sourceSnapshotHash: rawState?.sourceSnapshotHash,
          environment: brokerPort.environment,
          command,
        });
      } catch (_) {
        return { allowed: false, reason: "account_risk_metrics_unavailable" };
      }
      const observedAt = Date.parse(metrics?.observedAt || "");
      const age = Date.now() - observedAt;
      if (!metrics || metrics.available !== true ||
          metrics.accountStateVersion !== rawState?.accountStateVersion ||
          metrics.sourceSnapshotHash !== rawState?.sourceSnapshotHash ||
          !Number.isFinite(observedAt) || !Number.isInteger(maxRiskMetricsAgeMs) || maxRiskMetricsAgeMs < 0 ||
          age > maxRiskMetricsAgeMs || age < -5_000) {
        return { allowed: false, reason: "account_risk_metrics_stale_or_unbound" };
      }
      for (const key of ["dailyLossPercent", "drawdownPercent", "grossExposurePercent"]) {
        if (typeof metrics[key] !== "number" || !Number.isFinite(metrics[key]) || metrics[key] < 0) {
          return { allowed: false, reason: `account_risk_metric_${key}_invalid` };
        }
      }
      if (typeof metrics.proposedTradeRiskPercent !== "number" || !Number.isFinite(metrics.proposedTradeRiskPercent) || metrics.proposedTradeRiskPercent <= 0 ||
          !Number.isFinite(maxDeclaredRiskDeviationPercentPoints) || maxDeclaredRiskDeviationPercentPoints < 0 ||
          Math.abs(metrics.proposedTradeRiskPercent - command.riskPercent) > maxDeclaredRiskDeviationPercentPoints) {
        return { allowed: false, reason: "declared_risk_does_not_match_calculated_risk" };
      }
      state.account = {
        ...(state.account || {}),
        dailyLossPercent: metrics.dailyLossPercent,
        drawdownPercent: metrics.drawdownPercent,
        grossExposurePercent: metrics.grossExposurePercent,
      };
    }
    let policy;
    try { policy = await getSafetyPolicy({ command, state, environment: isPractice ? "practice" : "live" }); }
    catch (_) { return { allowed: false, reason: "safety_policy_unavailable" }; }
    if (!policy || typeof policy !== "object" || policy.available === false) {
      return { allowed: false, reason: "safety_policy_unavailable" };
    }
    return validateTradeSafety(command, state, policy);
  };
  for (const [name, fn] of Object.entries({ beforeExecute, afterExecute, onExecutionError })) {
    if (fn !== null && typeof fn !== "function") throw new TypeError(`${name}_must_be_function`);
  }
  const dispatcher = new CommandDispatcher({
    getCurrentState,
    validateSafety,
    executeBrokerCommand: async (command, state) => {
      const context = beforeExecute ? await beforeExecute(command, state) : null;
      try {
        const result = await brokerPort.execute(command);
        if (afterExecute) await afterExecute(command, result, state, context);
        return result;
      } catch (error) {
        if (onExecutionError) await onExecutionError(command, error, state, context);
        throw error;
      }
    },
    recordEvent,
    ledger,
  });

  return {
    environment: brokerPort.environment,
    executionEnabled: true,
    dispatcher,
    getUnresolvedCommandCount: () => ledger.getUnresolvedCount(),
    async migrate() { await ledger.migrate(); return true; },
  };
}

module.exports = { createLiveExecutionHost };
