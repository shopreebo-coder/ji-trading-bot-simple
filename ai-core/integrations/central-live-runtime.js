"use strict";

// Mandatory single-authority composition for FOREX ENGINE PRO Live.
// This module deliberately has no legacy-strategy fallback.
const { createAICore } = require("../index");
const { createLiveSnapshotProvider } = require("../../live/oanda-read-adapter");
const { createOandaAccountRiskProvider } = require("./oanda-account-risk-provider");
const { createLiveExecutionHost } = require("./live-execution-host");
const { createLiveAIAuthority } = require("./live-ai-authority");

function validateModelAndPolicyConfig({ env, symbols, instrumentSpecifications }) {
  if (!(env.AI_BASE_URL || env.GEMINI_API_KEY) || !(env.AI_API_KEY || env.GEMINI_API_KEY) || !(env.AI_MODEL || env.GEMINI_MODEL)) throw new Error("central_ai_model_configuration_required");
  symbols = Array.isArray(symbols) ? symbols : String(env.SYMBOLS || "").split(",").map(value => value.trim()).filter(Boolean);
  if (!symbols.length) throw new Error("central_ai_symbols_required");
  // Supervisor preflight can validate scalar policy without broker access.
  // Live startup supplies OANDA metadata and receives the complete policy.
  if (instrumentSpecifications != null && !Array.isArray(instrumentSpecifications)) throw new Error("oanda_instrument_metadata_invalid");

  // Instrument precision, minimum size and unit step come from OANDA account
  // metadata. Risk caps remain explicit, conservative policy values; none are
  // inferred from the account's current NAV (the separate baseline gate stays).
  const maxDailyTrades = Number(env.MAX_DAILY_TRADES || 3);
  const maxOpenPositions = Number(env.MAX_OPEN_TRADES || 3);
  // RISK_PERCENT is the legacy fraction (0.01 = 1%). RISK_PER_TRADE is
  // accepted only with an explicit unit because the deployed variable values
  // are not inspectable through the Railway OAuth connection. Guessing here
  // could silently multiply or divide position risk by 100.
  const riskFraction = resolveRiskFraction(env);
  const maxRiskPercent = riskFraction * 100;
  const policy = {
    maxDailyLossPercent: 2,
    maxDrawdownPercent: 5,
    maxGrossExposurePercent: 100,
    maxOpenPositions,
    maxDailyTrades,
    minMarginAvailable: 0,
    maxRiskPercent,
    pricePrecision: {}, minStopDistance: {}, minTradeUnits: {}, tradeUnitSteps: {},
    stopLossTighteningOnly: true,
  };
  if (!Number.isInteger(maxDailyTrades) || maxDailyTrades < 1 ||
      !Number.isInteger(maxOpenPositions) || maxOpenPositions < 1 ||
      !Number.isFinite(riskFraction) || riskFraction <= 0 || riskFraction > 1 ||
      !Number.isFinite(maxRiskPercent) || maxRiskPercent <= 0 || maxRiskPercent > 100) {
    throw new Error("execution_policy_environment_limits_invalid");
  }
  const specs = new Map((instrumentSpecifications || []).map(item => [item.symbol, item]));
  for (const symbol of symbols) {
    if (instrumentSpecifications == null) continue;
    const spec = specs.get(symbol);
    if (!spec || spec.tradeable !== true ||
        !Number.isInteger(spec.pricePrecision) || spec.pricePrecision < 0 || spec.pricePrecision > 10 ||
        !Number.isFinite(spec.minStopDistance) || spec.minStopDistance <= 0 ||
        !Number.isFinite(spec.minTradeUnits) || spec.minTradeUnits <= 0 ||
        !Number.isFinite(spec.tradeUnitSteps) || spec.tradeUnitSteps <= 0) {
      throw new Error(`execution_policy_instrument_spec_missing_or_invalid:${symbol}`);
    }
    policy.pricePrecision[symbol] = spec.pricePrecision;
    policy.minStopDistance[symbol] = spec.minStopDistance;
    policy.minTradeUnits[symbol] = spec.minTradeUnits;
    policy.tradeUnitSteps[symbol] = spec.tradeUnitSteps;
  }
  return policy;
}


function resolveRiskFraction(env = process.env) {
  const hasLegacy = env.RISK_PERCENT != null && String(env.RISK_PERCENT).trim() !== "";
  const hasPerTrade = env.RISK_PER_TRADE != null && String(env.RISK_PER_TRADE).trim() !== "";
  if (hasLegacy && hasPerTrade) throw new Error("risk_config_ambiguous_set_only_one_of_RISK_PERCENT_or_RISK_PER_TRADE");
  if (hasLegacy) return Number(env.RISK_PERCENT);
  if (hasPerTrade) {
    const raw = String(env.RISK_PER_TRADE).trim();
    const explicitPercent = raw.endsWith("%");
    const value = Number(explicitPercent ? raw.slice(0, -1).trim() : raw);
    const unit = explicitPercent ? "percent" : String(env.RISK_PER_TRADE_UNIT || "").trim().toLowerCase();
    if (!Number.isFinite(value) || !["fraction", "percent"].includes(unit)) {
      throw new Error("risk_per_trade_unit_required_use_RISK_PER_TRADE_UNIT_fraction_or_percent");
    }
    return unit === "percent" ? value / 100 : value;
  }
  return 0.0025;
}

function isBrokerExecutionApproved({ env = process.env, brokerEnvironment } = {}) {
  if (brokerEnvironment === "practice") return env.AI_CORE_PRACTICE_APPROVED === "true";
  if (brokerEnvironment === "live") return env.AI_CORE_LIVE_APPROVED === "true";
  return false;
}

function validateConfig({ env, baseUrl, accountId, apiKey, brokerEnvironment, symbols, instrumentSpecifications }) {
  const policy = validateModelAndPolicyConfig({ env, symbols, instrumentSpecifications });
  const effectiveBaseUrl = brokerEnvironment ? (brokerEnvironment === "live" ? "https://api-fxtrade.oanda.com" : brokerEnvironment === "practice" ? "https://api-fxpractice.oanda.com" : null) : baseUrl;
  if ((!brokerEnvironment && !apiKey) || !accountId) throw new Error("oanda_account_credentials_required");
  if (effectiveBaseUrl !== "https://api-fxpractice.oanda.com" && effectiveBaseUrl !== "https://api-fxtrade.oanda.com") throw new Error("oanda_environment_not_allowlisted");
  if (effectiveBaseUrl === "https://api-fxtrade.oanda.com" && env.AI_CORE_LIVE_APPROVED !== "true") throw new Error("live_environment_requires_separate_approval");
  return policy;

}

async function createCentralLiveRuntime({ db, brokerPort, env = process.env, accountId, symbols, timeframe, recordEvent, beginCloseIntent, markCloseIntentResult, commitTradeClose, canWriteNonCritical = async () => true, clock = () => Date.now() }) {
  if (!db || typeof db.exec !== "function" || typeof db.all !== "function" || typeof db.get !== "function") throw new Error("central_ai_database_required");
  if (typeof recordEvent !== "function" || typeof beginCloseIntent !== "function" || typeof markCloseIntentResult !== "function" || typeof commitTradeClose !== "function") throw new Error("central_ai_telemetry_lifecycle_dependencies_required");
  if (!brokerPort || typeof brokerPort.getPrice !== "function" || typeof brokerPort.getOpenTrades !== "function" || typeof brokerPort.execute !== "function") throw new Error("live_owned_oanda_broker_port_required");
  if (!Array.isArray(symbols) || !symbols.length) throw new Error("central_ai_symbols_required");
  if (typeof brokerPort.getInstrumentSpecifications !== "function") throw new Error("live_oanda_instrument_metadata_port_required");
  const instrumentSpecifications = await brokerPort.getInstrumentSpecifications(symbols);
  const executionPolicy = validateConfig({ env, accountId, brokerEnvironment: brokerPort.environment, symbols, instrumentSpecifications });

  const snapshotProvider = createLiveSnapshotProvider({
    getPrice: brokerPort.getPrice,
    getCandles: (symbol, tf) => brokerPort.getCandles(symbol, tf, 100),
    getAccount: brokerPort.getAccount,
    getOpenTrades: brokerPort.getOpenTrades,
    clock,
  });

  const verifiedBaselineProvider = async ({ accountId: requestedAccountId, utcDay, requiredObservedAt, environment }) => {
    // The seed table must contain an independently verified exact UTC-day-start
    // NAV. Never substitute the current NAV or an arbitrary intraday balance.
    const row = await db.get(
      "SELECT account_id, utc_day, equity, observed_at, environment, source, evidence_ref FROM ai_core_verified_day_start_baselines WHERE account_id = ? AND utc_day = ? AND environment = ?",
      requestedAccountId, utcDay, environment,
    );
    if (!row || row.account_id !== requestedAccountId || row.utc_day !== utcDay || row.environment !== environment || row.observed_at !== requiredObservedAt ||
        !["oanda_account_statement", "oanda_midnight_snapshot"].includes(row.source) || typeof row.evidence_ref !== "string" || row.evidence_ref.length < 3) {
      throw new Error("verified_utc_day_start_equity_baseline_missing_or_unproven");
    }
    return { accountId: row.account_id, equity: Number(row.equity), observedAt: row.observed_at };
  };

  await db.exec(`CREATE TABLE IF NOT EXISTS ai_core_verified_day_start_baselines (
    account_id TEXT NOT NULL, utc_day TEXT NOT NULL, equity REAL NOT NULL,
    observed_at TEXT NOT NULL, environment TEXT NOT NULL, source TEXT NOT NULL,
    evidence_ref TEXT NOT NULL,
    PRIMARY KEY(account_id, utc_day, environment)
  )`);

  const { createForexEngineReader } = require("./forex-engine-reader");
  const engineReader = createForexEngineReader(db);
  const knowledgeProvider = async ({ symbol }) => {
    let rows;
    try {
      rows = await db.all(
        "SELECT domain, artifact, version, value, checksum, training_events, confidence, created_at FROM knowledge_artifacts WHERE superseded_at IS NULL ORDER BY domain, artifact LIMIT 30",
      );
    } catch (error) {
      return { available: false, symbol, artifacts: [], reason: "knowledge_store_unavailable", error: String(error?.message || error) };
    }
    const artifacts = rows.map(row => {
      let value = row.value;
      if (typeof value === "string") {
        try { value = JSON.parse(value); } catch { value = value.slice(0, 4000); }
      }
      const serialized = JSON.stringify(value);
      if (serialized && Buffer.byteLength(serialized, "utf8") > 12000) value = { truncated: true, preview: serialized.slice(0, 4000) };
      return { domain: row.domain, artifact: row.artifact, version: Number(row.version), checksum: row.checksum, trainingEvents: Number(row.training_events || 0), confidence: row.confidence ?? null, createdAt: row.created_at, value };
    });
    return { available: true, symbol, artifacts };
  };
  const { store, model, service, experienceIngestor } = await createAICore({
    db,
    engineReader,
    knowledgeProvider,
    canWriteNonCritical,
    policy: {
      executionAuthority: "AI_CORE",
      executionEnabled: true,
      requireKnowledgeEvidence: false,
      maxProposedRiskPercent: executionPolicy.maxRiskPercent,
      maxOpenPositions: executionPolicy.maxOpenPositions,
    },
  });
  if (!model.isConfigured()) throw new Error("central_ai_model_not_configured");

  const riskProvider = createOandaAccountRiskProvider({
    db,
    snapshotProvider,
    getVerifiedDayStartBaseline: verifiedBaselineProvider,
    clock,
  });
  await riskProvider.migrate();

  const executionHost = createLiveExecutionHost({
    db, brokerPort,
    getCurrentState: async (command) => {
      const state = await snapshotProvider.getCurrentState(command);
      if (!state?.available) return state;
      const day = new Date(clock()).toISOString().slice(0, 10);
      const count = await db.get("SELECT COUNT(*) AS n FROM events WHERE type = 'trade_open' AND substr(ts,1,10) = ?", day);
      return { ...state, dailyTradeCount: Number(count?.n || 0) };
    },
    getSafetyPolicy: async () => ({ available: true, ...executionPolicy }),
    getRiskMetrics: (args) => riskProvider.getRiskMetrics(args),
    recordEvent,
    executionEnabled: isBrokerExecutionApproved({ env, brokerEnvironment: brokerPort.environment }),
    allowLive: env.AI_CORE_LIVE_APPROVED === "true",
    beforeExecute: async (command) => {
      if (command.action !== "CLOSE") return null;
      let transactionCursor = null;
      try { transactionCursor = await brokerPort.getTransactionCursor(); }
      catch (error) { await recordEvent({ type: "AI_CORE_CLOSE_CURSOR_UNAVAILABLE", tradeId: command.tradeId, reason: String(error?.message || error) }); }
      const intentId = command.messageId;
      await beginCloseIntent({ intentId, tradeId: String(command.tradeId), transactionCursor });
      return { intentId, transactionCursor };
    },
    afterExecute: async (command, result, state, context) => {
      if (command.action === "OPEN" && result?.status === "FILLED") {
        const fill = result.brokerResponse || {};
        const opened = fill.tradeOpened || (Array.isArray(fill.tradesOpened) ? fill.tradesOpened[0] : null);
        const tradeId = String(opened?.tradeID || opened?.tradeId || "");
        if (!tradeId || !fill.id) throw new Error("oanda_open_fill_trade_identity_missing");
        await recordEvent({
          type: "trade_open", authority: "AI_CORE", signalId: command.correlationId,
          tradeId, transactionId: String(fill.id), symbol: command.symbol,
          side: command.side.toLowerCase(), units: command.units,
          stopLoss: command.stopLoss, takeProfit: command.takeProfit,
          risk: command.riskPercent, brokerPrice: fill.price || null,
          brokerUnits: fill.units || null, timestamp: new Date(clock()).toISOString(),
        });
      }
      if (command.action === "CLOSE") {
        const intentId = context?.intentId;
        const fill = result?.brokerResponse || {};
        const transactionId = String(fill.id || fill.transactionID || "");
        const closed = Array.isArray(fill.tradesClosed) ? fill.tradesClosed : [];
        const exactTrade = closed.find(item => String(item?.tradeID) === String(command.tradeId));
        if (result?.status !== "FILLED" || !/^\d+$/.test(transactionId) || !exactTrade || !intentId) {
          if (intentId) await markCloseIntentResult({ intentId, status: "UNKNOWN", error: "broker_close_fill_not_exactly_confirmed" });
          throw new Error("oanda_close_fill_not_exactly_confirmed");
        }
        await markCloseIntentResult({ intentId, status: "CONFIRMED", transactionId });
        const position = (state?.accountState?.positions || []).find(item => String(item.tradeId) === String(command.tradeId));
        const realizedPnl = Number(exactTrade.realizedPL ?? exactTrade.realizedPnl);
        const event = {
          type: "trade_close", authority: "AI_CORE", tradeId: String(command.tradeId),
          symbol: command.symbol, side: position?.side?.toLowerCase() || null,
          transactionId, realizedPnl: Number.isFinite(realizedPnl) ? realizedPnl : null,
          openPrice: position?.openPrice ?? null,
          exitPrice: fill.price == null ? null : String(fill.price),
          brokerPrice: fill.price == null ? null : String(fill.price),
          brokerUnits: exactTrade.units == null ? null : String(exactTrade.units),
          closeKind: "FULL", timestamp: new Date(clock()).toISOString(),
        };
        const committed = await commitTradeClose({ transactionId, tradeId: String(command.tradeId), closeKind: "FULL", event });
        if (!committed?.committed && !committed?.duplicate) throw new Error("durable_ai_core_close_commit_failed");
        await markCloseIntentResult({ intentId, status: "RESOLVED", transactionId });
      }
    },
    onExecutionError: async (command, error, state, context) => {
      if (command.action === "CLOSE" && context?.intentId) {
        try { await markCloseIntentResult({ intentId: context.intentId, status: "UNKNOWN", error: String(error?.message || error) }); }
        catch (transitionError) { await recordEvent({ type: "AI_CORE_CLOSE_INTENT_TRANSITION_ERROR", tradeId: command.tradeId, reason: String(transitionError?.message || transitionError) }); }
      }
    },
  });
  await executionHost.migrate();

  const authority = createLiveAIAuthority({
    service,
    dispatcher: executionHost.dispatcher,
    clock,
    getDecisionSnapshot: async ({ symbol, tradeId }) => {
      const market = await snapshotProvider.getMarketSnapshot(symbol, timeframe);
      const state = await snapshotProvider.getCurrentState({ symbol, sourceSnapshotHash: market.sourceSnapshotHash });
      if (!state.available) return { available: false, reason: state.reason };
      const position = state.accountState.positions.find(item => tradeId ? String(item.tradeId) === String(tradeId) : item.symbol === symbol) || null;
      if (tradeId && !position) return { available: false, reason: "requested_open_position_missing" };
      return {
        available: true,
        market: market.market,
        accountState: state.accountState,
        accountStateVersion: state.accountStateVersion,
        sourceSnapshotHash: state.sourceSnapshotHash,
        position,
        portfolio: {
          balance: state.accountState.balance,
          marginUsed: state.accountState.marginUsed,
          currency: state.accountState.currency,
          openPositions: state.accountState.positions.length,
          positions: state.accountState.positions,
          accountStateVersion: state.accountStateVersion,
        },
      };
    },
    getPortfolioPolicy: async () => ({ available: true }),
    ttlMs: Number(env.AI_CORE_COMMAND_TTL_MS || 15000),
    maxMarketSnapshotAgeMs: Number(env.AI_CORE_MAX_SNAPSHOT_AGE_MS || 15000),
  });

  let cycleInFlight = false;
  return Object.freeze({
    authority: "AI_CORE",
    executionEnvironment: executionHost.environment, brokerOwner: "LIVE",
    async runCycle({ allowEntries = true } = {}) {
      if (cycleInFlight) return { status: "BLOCKED", reason: "central_ai_cycle_in_flight" };
      cycleInFlight = true;
      try {
        const unresolvedCommands = await executionHost.getUnresolvedCommandCount();
        const entriesPermitted = allowEntries === true && unresolvedCommands === 0;
        const state = await brokerPort.getOpenTrades();
        const results = [];
        for (const symbol of symbols) {
          const matching = state.filter(trade => trade.instrument === symbol);
          const targets = matching.length ? matching.map(trade => String(trade.id)) : (entriesPermitted ? [null] : []);
          for (const tradeId of targets) {
            const result = await authority.decideAndDispatch({ symbol, tradeId: tradeId || undefined });
            results.push({ symbol, tradeId, ...result });
            await recordEvent({ type: "AI_CORE_LIVE_DECISION", authority: "AI_CORE", symbol, tradeId, status: result.status, reason: result.reason || null, decisionId: result.decisionId || null });
          }
        }
        return { status: results.every(item => item.status === "BLOCKED" || item.status === "REJECTED") ? "NO_EXECUTION" : "COMPLETED", entriesPermitted, unresolvedCommands, results };
      } finally { cycleInFlight = false; }
    },
  });
}

module.exports = { createCentralLiveRuntime, validateConfig, validateModelAndPolicyConfig, isBrokerExecutionApproved, resolveRiskFraction };
