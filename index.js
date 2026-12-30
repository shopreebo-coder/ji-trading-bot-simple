require("dotenv").config();
const axios  = require("axios");
const crypto = require("crypto"); // signalId generation — TELEMETRY ONLY
const { CooperativeManager, canCollectLiveBaseline } = require("./telemetry/managers/CooperativeManager");
const { SelectedAdvisor } = require("./telemetry/managers/SelectedAdvisor");
const { ExitEngineX } = require("./telemetry/exit-engine-x");
const { classifyDMetaReaction } = require("./telemetry/managers/DMetaAdvisoryContract");
const cooperativeManager = new CooperativeManager();

// Telemetry — loaded with fallback so bot works even without better-sqlite3
let logEvent = () => {};
let telemetryDb = null;
let commitTradeClose = async () => { throw new Error("durable_close_telemetry_unavailable"); };
let beginCloseIntent = async () => { throw new Error("durable_close_telemetry_unavailable"); };
let markCloseIntentResult = async () => { throw new Error("durable_close_telemetry_unavailable"); };
let ensureCloseLifecycle = async () => { throw new Error("durable_close_telemetry_unavailable"); };
let storageBudget = { getUsage: async () => ({ status: "UNKNOWN", allowNonCriticalWrites: false }) };
try {
  const telemetry = require("./telemetry");
  logEvent = telemetry.logEvent;
  telemetryDb = telemetry.db;
  commitTradeClose = telemetry.commitTradeClose;
  beginCloseIntent = telemetry.beginCloseIntent;
  markCloseIntentResult = telemetry.markCloseIntentResult;
  ensureCloseLifecycle = telemetry.ensureCloseLifecycle;
  storageBudget = telemetry.storageBudget;
} catch (e) {
  console.error("[TELEMETRY] Not loaded:", e.message);
}

const exitEngineX = new ExitEngineX({ db: telemetryDb, logEvent });

// Shadow Gate — Snowball Lab Meta D integration v40.1
// OBSERVE mode by default (data collection, never blocks). Fail-safe: always-allow on error.
let shadowGate = async (_signal) => ({ blocked: false, mode: "FAILSAFE" });
try {
  shadowGate = require("./telemetry/shadowlab").shadowGate;
} catch (e) {
  console.error("[SHADOW_GATE] Not loaded:", e.message);
}

// Durable OANDA close recovery. This runtime is read-only against OANDA history;
// it never resubmits a close order. Startup remains fail-closed on ambiguity.
const { createOandaCloseRecoveryRuntime } = require("./ai-core/execution/oanda-close-recovery-runtime");
let closeRecoveryReady = false;
let closeRecoveryRuntime = null;
let liveBrokerPort = null;
function getLiveBrokerPort() {
  if (liveBrokerPort) return liveBrokerPort;
  const { createOandaBrokerGateway } = require("./live/oanda-broker-gateway");
  liveBrokerPort = createOandaBrokerGateway({ http: axios, baseUrl: BASE_URL, accountId: ACCOUNT_ID, apiKey: API_KEY });
  return liveBrokerPort;
}
async function initializeCloseRecovery() {
  await ensureCloseLifecycle();
  const brokerPort = getLiveBrokerPort();
  closeRecoveryRuntime = createOandaCloseRecoveryRuntime({
    db: telemetryDb,
    enabled: true,
    logger: (event) => console.log("[CLOSE RECOVERY]", JSON.stringify(event)),
    oanda: {
      getTransaction: (id) => brokerPort.getTransaction(id),
      getTransactionsSinceId: (id) => brokerPort.getTransactionsSinceId(id),
      getOpenTrades: () => brokerPort.getOpenTrades(),
    },
    commitTradeClose,
    commit: async (confirmation) => commitTradeClose(confirmation),
    markCloseIntentConfirmed: ({ intentId, transactionId }) => markCloseIntentResult({ intentId, status: "CONFIRMED", transactionId }),
    markCloseIntentResolved: ({ intentId, transactionId }) => markCloseIntentResult({ intentId, status: "RESOLVED", transactionId }),
    getCloseRecoverySnapshot: async ({ limit = 100 } = {}) => {
      const intents = await telemetryDb.all(
        "SELECT intent_id, trade_id, status, broker_transaction_id, transaction_cursor FROM ai_core_close_intents WHERE status IN ('SUBMITTING','UNKNOWN','CONFIRMED') ORDER BY created_at ASC LIMIT ?",
        Math.max(1, Math.min(1000, Number(limit) || 100)),
      );
      const unresolvedTotal = Number((await telemetryDb.get("SELECT COUNT(*) AS n FROM ai_core_close_intents WHERE status IN ('SUBMITTING','UNKNOWN','CONFIRMED')"))?.n || 0);
      const committingReconciliations = Number((await telemetryDb.get("SELECT COUNT(*) AS n FROM ai_core_broker_reconciliation WHERE status='COMMITTING'"))?.n || 0);
      return { intents, unresolvedTotal, committingReconciliations, truncated: unresolvedTotal > intents.length };
    },
  });
  const state = await closeRecoveryRuntime.run();
  closeRecoveryReady = state.ready === true;
  if (!closeRecoveryReady) console.error("[CLOSE RECOVERY] New entries blocked after unresolved close; open-position management remains active", state.status, state.error || "unresolved close state");
  else console.log("[CLOSE RECOVERY] Startup reconciliation READY");
  return state;
}

let liveTelemetryReconciler = null;
async function initializeLiveTelemetryReconciler() {
  if (liveTelemetryReconciler) return liveTelemetryReconciler;
  if (!telemetryDb || typeof logEvent !== "function") throw new Error("live_telemetry_reconciler_storage_required");
  const { TelemetryReconciler } = require("./telemetry/managers/TelemetryReconciler");
  const brokerPort = getLiveBrokerPort();
  liveTelemetryReconciler = new TelemetryReconciler({
    db: telemetryDb,
    logEvent,
    oanda: {
      getClosedTrades: async (count) => brokerPort.getClosedTrades(count),
      getTransaction: async (id) => brokerPort.getTransaction(id),
    },
    logger: { info: (message) => console.log(message), error: (message) => console.error(message) },
  });
  await liveTelemetryReconciler.start();
  console.log("[TELEMETRY RECONCILER] Running inside Live via the shared OANDA gateway");
  return liveTelemetryReconciler;
}

console.log("FOREX ENGINE PRO v39.1 (BALANCED MTF)");

const API_KEY    = process.env.OANDA_API_KEY;
const ACCOUNT_ID = process.env.OANDA_ACCOUNT_ID;

const OANDA_ENV = String(
  process.env.OANDA_ENV || process.env.OANDA_ENVIRONMENT || "practice"
).trim().toLowerCase();
const BASE_URL =
  OANDA_ENV === "live"
    ? "https://api-fxtrade.oanda.com"
    : "https://api-fxpractice.oanda.com";

const SYMBOLS          = (process.env.SYMBOLS || "").split(",").map(value => value.trim()).filter(Boolean);
// DISABLED_SYMBOLS — set in Railway env to pause weak pairs without redeploy
// e.g. DISABLED_SYMBOLS=AUD_USD,NZD_USD
const DISABLED_SYMBOLS = (process.env.DISABLED_SYMBOLS || "").split(",").filter(Boolean);

const MAIN_TIMEFRAME   = process.env.TIMEFRAME || "M5";
const ENTRY_TIMEFRAME  = "M1";
const OANDA_CANDLES_TIMEOUT_MS = Math.max(
  1000,
  parseInt(process.env.OANDA_CANDLES_TIMEOUT_MS || "10000", 10) || 10000,
);
const RISK_PERCENT     = parseFloat(process.env.RISK_PERCENT || "0.01");
const MAX_OPEN_TRADES  = parseInt(process.env.MAX_OPEN_TRADES || "2");
const MAX_DAILY_TRADES = parseInt(process.env.MAX_DAILY_TRADES || "50");
const MIN_STRENGTH     = parseFloat(process.env.MIN_STRENGTH    || "0.08");   // Task 2: relaxed from 0.12
const TRAILING_MIN_AGE_SECONDS       = parseFloat(process.env.TRAILING_MIN_AGE_SECONDS || "60");
const TRAILING_MIN_PROFIT_PIPS       = parseFloat(process.env.TRAILING_MIN_PROFIT_PIPS || "2.0");
const TRAILING_MIN_SL_IMPROVEMENT_PIPS = parseFloat(process.env.TRAILING_MIN_SL_IMPROVEMENT_PIPS || "0.5");
const TRAILING_SL_BUFFER_PIPS        = parseFloat(process.env.TRAILING_SL_BUFFER_PIPS || "0.2");

console.log(`MAX_OPEN_TRADES=${MAX_OPEN_TRADES}`);
console.log(`MAX_DAILY_TRADES=${MAX_DAILY_TRADES}`);
console.log(`SYMBOLS=${SYMBOLS}`);
console.log(
  `[OANDA_CONFIG] environment=${OANDA_ENV}` +
  ` baseUrl=${BASE_URL}` +
  ` accountIdPresent=${Boolean(ACCOUNT_ID)}` +
  ` apiKeyPresent=${Boolean(API_KEY)}` +
  ` mainTimeframe=${MAIN_TIMEFRAME}` +
  ` candleTimeoutMs=${OANDA_CANDLES_TIMEOUT_MS}`,
);

const COOPERATIVE_URL = `http://127.0.0.1:${process.env.PORT || 3001}`;
async function cooperativeEntry(signal) {
  try {
    const response = await axios.post(`${COOPERATIVE_URL}/api/cooperative/entry`, signal, { timeout: 1500 });
    const selectedAdvisorContext = response.data?.selectedAdvisorContext || null;
    const receiptEvents = SelectedAdvisor.buildLiveReceiptEvents(response.data, signal);
    for (const event of receiptEvents) Promise.resolve(logEvent(event)).catch(() => {});
    return {
      action: "ABSTAIN",
      decision: response.data?.decision || "ABSTAIN",
      contextId: response.data?.contextId || null,
      confidenceScore: response.data?.confidenceScore ?? null,
      confidenceTier: response.data?.confidenceTier || null,
      shadowConsensus: response.data?.shadowConsensus || null,
      shadowConfidence: response.data?.shadowConfidence || null,
      selectedEngineDecision: response.data?.selectedEngineDecision || response.data?.decision || "ABSTAIN",
      selectedEngineConfidence: response.data?.selectedEngineConfidence || {
        tier: response.data?.confidenceTier || null,
        score: response.data?.confidenceScore ?? null,
      },
      knowledgeEvidence: response.data?.knowledgeEvidence || { available: false, matchCount: 0 },
      capitalGateDecision: response.data?.capitalGateDecision || "ABSTAIN",
      capitalGateReason: response.data?.capitalGateReason || "capital_gate_response_missing",
      executionAllowed: false,
      advisoryOnly: true,
      authoritativeLayer: "AI_CORE",
      selectedAdvisorContext,
      selectedAdvisorRead: receiptEvents.length > 0,
      dMetaEntry: response.data?.dMetaEntry || response.data?.dMetaSuggestion || null,
    };
  } catch (_) {
    return {
      action: "ABSTAIN",
      decision: "ABSTAIN",
      contextId: null,
      shadowConsensus: null,
      shadowConfidence: null,
      selectedEngineDecision: "ABSTAIN",
      selectedEngineConfidence: { tier: null, score: null },
      knowledgeEvidence: { available: false, matchCount: 0 },
      capitalGateDecision: "ABSTAIN",
      capitalGateReason: "cooperative_entry_timeout_or_failure",
      executionAllowed: false,
      advisoryOnly: true,
      authoritativeLayer: "AI_CORE",
      selectedAdvisorContext: null,
      selectedAdvisorRead: false,
      dMetaEntry: null,
    };
  }
}

const dMetaEntryBySignal = {};
function recordDMetaEntryHandoff(signal = {}, cooperation = {}) {
  const signalId = signal.signalId || signal.signal_id || null;
  const suggestion = cooperation.dMetaEntry || null;
  if (signalId) dMetaEntryBySignal[signalId] = suggestion;
  logEvent({
    type: "d_meta_entry_live_handoff",
    signalId,
    symbol: signal.symbol || null,
    side: signal.side || null,
    action: suggestion?.action || null,
    suggestion,
    receivedByLiveBot: !!suggestion,
    advisoryOnly: true,
    authoritativeLayer: "live_bot",
  });
}

function logControlledLiveDecision(signal = {}, cooperation = {}, liveFinalDecision = "ABSTAIN") {
  logEvent({
    type: "controlled_live_decision",
    signalId: signal.signalId || signal.signal_id || null,
    symbol: signal.symbol || null,
    side: signal.side || null,
    shadow_consensus: cooperation.shadowConsensus || null,
    shadow_confidence: cooperation.shadowConfidence || null,
    selected_engine_decision: cooperation.selectedEngineDecision || "ABSTAIN",
    selected_engine_confidence: cooperation.selectedEngineConfidence || { tier: null, score: null },
    knowledge_evidence: cooperation.knowledgeEvidence || { available: false, matchCount: 0 },
    capital_gate_decision: cooperation.capitalGateDecision || "ABSTAIN",
    capital_gate_reason: cooperation.capitalGateReason || null,
    live_final_decision: liveFinalDecision,
  });
}

async function cooperativeAdvisory(state) {
  try {
    const response = await axios.post(`${COOPERATIVE_URL}/api/cooperative/advisory`, state, { timeout: 1500 });
    // Legacy Shadow/Cooperative output is retained as telemetry only. It cannot
    // alter the action supplied by the single central AI Core authority.
    const suggestedAction = response.data?.action || "HOLD";
    const dMetaPosition = response.data?.dMetaPosition || response.data?.dMeta || null;
    logEvent({
      type: "d_meta_position_live_handoff",
      signalId: state.signalId || null,
      tradeId: state.tradeId || null,
      symbol: state.symbol || null,
      side: state.side || null,
      action: dMetaPosition?.action || null,
      suggestion: dMetaPosition,
      liveAction: state.liveAction || "HOLD",
      advisoryAction: suggestedAction,
      reaction: classifyDMetaReaction(dMetaPosition, state.liveAction || "HOLD"),
      receivedByLiveBot: !!dMetaPosition,
      advisoryOnly: true,
      authoritativeLayer: "AI_CORE",
    });
    return state?.liveAction || "HOLD";
  } catch (_) {
    // Fail-safe: return what Live Engine was going to do anyway.
    return state?.liveAction || "HOLD";
  }
}

// ── SELECTED ENGINE SIGNAL NOTIFY — fire-and-forget ──────────────────────────
// Called once per signal_detected so Selected Engine ring stays current even
// when market conditions mean no candidate ever reaches the BUY/SELL gate.
// NEVER awaited — result is always discarded — has zero effect on trade logic.
function cooperativeSignal(signal) {
  axios.post(
    `${COOPERATIVE_URL}/api/cooperative/signal`,
    signal,
    { timeout: 1500 }
  ).then((response) => {
    const receiptEvents = SelectedAdvisor.buildLiveReceiptEvents(response.data, signal);
    for (const event of receiptEvents) Promise.resolve(logEvent(event)).catch(() => {});
  }).catch(() => {}); // best-effort — error is silently dropped
}

let dailyTrades  = 0;
let lastTradeDay = new Date().getUTCDate();

const cooldownMap = {};
const tradeLocks  = {};
const stats = {
  wins: 0,
  losses: 0,
  totalTrades: 0,
  totalPeakPips: 0,
  totalDurationMin: 0,
};

const tradePeak      = {};
const tradeBreakEven = {};
const tradeTrailingActivated = {};
const trailingTelemetryCounters = {
  trailingActivated:       0,
  trailingMoved:            0,
  trailingBlockedAge:       0,
  trailingBlockedProfit:    0,
  trailingBlockedImprovement: 0,
};

// ── MFE TIME SNAPSHOTS — TELEMETRY ONLY ──────────────────────────────────────
// Peak pip value captured at 30 s, 60 s, 120 s after entry.
// Set once per threshold; never overwritten. Null if trade closed before mark.
const tradeMfe30  = {};  // peak pips at 30 s post-entry
const tradeMfe60  = {};  // peak pips at 60 s post-entry
const tradeMfe120 = {};  // peak pips at 120 s post-entry
const lastTradeDirection = {};  // TELEMETRY ONLY — last trade side per symbol (cooldown analysis)

// ── MAE / MFE telemetry — TELEMETRY ONLY ────────────────────────────────────
const tradeMAE             = {};  // max adverse excursion (most negative pips seen)
const tradeTimeToProfit    = {};  // minutes from open until pips first went > 0
const tradeTimeToDd        = {};  // minutes from open until pips first went < 0
const tradeBeTime          = {};  // minutes from open until break-even SL was moved
const tradeFloorLevel     = {};  // tradeId → dynamic profit floor (pips) — set once MFE >= 2p (v39.4)
const tradeFloorTriggered = {};  // tradeId → boolean — was floor the exit mechanism (v39.4 telemetry)
const tradePostEntryLogged = {};  // flag: post_entry_failure fired for this trade
const tradeEntryMeta       = {};  // tradeId → entry meta (passCount, condition states) for post_entry forensics
const symbolEntryMeta      = {};  // symbol  → entry meta, bridged to tradeId in manageTrades on first tick

// ── SIGNAL LIFECYCLE — TELEMETRY ONLY ───────────────────────────────────────
// signalId generated per strategy() call, propagated through full event chain.
// symbolSignalId: symbol → signalId, set at trade-open, consumed by manageTrades.
// tradeSignalId: tradeId → signalId, linked from symbolSignalId on first tick.
const symbolSignalId = {};
const tradeSignalId  = {};

// ── ENTRY EFFICIENCY — TELEMETRY ONLY ────────────────────────────────────────
// Best favorable pip move in first 2 minutes — proxy for entry timing quality.
// High = price moved quickly in direction = good entry. Low/negative = poor entry.
const tradeEntry2MinBest = {};  // tradeId → max pips seen while minutesOpen < 2

// ── TRADE STATE SNAPSHOT — TELEMETRY ONLY ────────────────────────────────────
// lastSnapshotTime[tradeId] → timestamp; emit trade_state_snapshot every 30 s.
const lastSnapshotTime = {};

// ── SPREAD HISTORY for percentile classification — TELEMETRY ONLY ────────────
const spreadHistory = {};   // symbol → number[] (last 200 readings)
const lastMidPrice  = {};   // symbol → last mid price (blocked outcome tracking)

// ── ROLLING BLOCK COUNTERS — TELEMETRY ONLY ───────────────────────────────────
// Incremented at each filter block. Printed every 5 min via startBlockSummaryPrinter().
// NO strategy decision reads these counters. Purpose: identify dominant choke points.
const blockCounters = {
  spread_block:      0,
  pullback_block:    0,
  cooldown_block:    0,
  exhaustion_block:  0,
  correlation_block: 0,
  margin_block:      0,
  spread_edge_block: 0,
};

// ── CONDITION-GATE BLOCK COUNTERS — TELEMETRY ONLY ───────────────────────────
// Tracks how often each entry gate condition is FALSE after all pre-filters pass.
// Shows whether entry paralysis lives in pre-filters or in the condition gate itself.
// NEVER read by any strategy logic.
const conditionBlockCounters = {};

// ── GATE PASS-RATE COUNTERS — TELEMETRY ONLY ─────────────────────────────────
// Accumulates per-condition pass rates across every pipeline evaluation.
// "Passes" = condition is TRUE for at least one direction (buy OR sell).
// Directional-neutral conditions (ema, strength) track once.
// Printed every 5 min as GATE_PASS_RATE — shows which condition is hardest to satisfy.
// NEVER read by any strategy logic.
const gatePassCounters = {
  total:       0,
  m5_trend:    0,  // lastFast > lastSlow  (buy) or < (sell)
  m5_candle:   0,  // bullishOrNeutralCandle OR bearishOrNeutralCandle on M5 last
  m5_close:    0,  // lastClose > lastFast (buy) or < (sell)
  m5_ema:      0,  // emaDistance > 1.8 (same for both)
  m5_strength: 0,  // candleStrength > MIN_STRENGTH (default 0.08, was 0.12)
  m1_trend:    0,  // m1LastFast > m1LastSlow (buy) or < (sell)
  m1_candle:   0,  // m1Bullish or m1Bearish (current M1 candle)
  m1_prev:     0,  // bullishOrNeutralCandle(m1PrevCandle) or bearish equiv
  m1_close:    0,  // m1LastClose > m1LastFast (buy) or < (sell)
  any_signal:  0,  // both buy AND sell fully pass
};

// ── PRE-FILTER FUNNEL COUNTERS — TELEMETRY ONLY ──────────────────────────────
// Tracks the full evaluation funnel from strategy() entry to trade placement.
// evaluations:     past cooldown/correlation/disabled (before spread fetch)
// spread_pass:     passed spread ≤ 2.0 check
// exhaustion_pass: passed both exhaustion checks (candle + price stretch)
// spread_edge_pass: passed edge ratio check
// gate_reached:    past pullback + margin — reached BUY/SELL evaluation
// entry_allowed:   trade actually placed (BUY or SELL fired)
// Printed every 5 min as PRE_FILTER_PASS_RATE. NEVER read by strategy logic.
const preFilterCounters = {
  evaluations:                    0,
  spread_pass:                    0,
  exhaustion_pass:                0,
  spread_edge_pass:               0,
  gate_reached:                   0,
  entry_allowed:                  0,
  weak_relaxed_no_trend_rejected: 0,   // v39.4b: RELAXED + no M5 trend + no M1 trend
};

// ── FILTER EFFECTIVENESS COUNTERS — TELEMETRY ONLY ───────────────────────────
// In-memory tally of post-block market outcomes by filter type.
// Updated by checkBlockedOutcomes() when the 15-min delayed price check resolves.
// "trended": absPips > 5 — market moved significantly after block (filter may have
//            suppressed a valid entry — evidence to relax threshold further).
// "flat":    absPips ≤ 5 — market stagnant (filter may have protected correctly).
// avg_move_pips = totalMovePips / blocked — true average regardless of threshold.
// NEVER read by strategy logic. Purpose: evidence-based threshold calibration.
const filterEffectivenessCounters = {
  exhaustion:  { blocked: 0, trended: 0, flat: 0, totalMovePips: 0 },
  spread_edge: { blocked: 0, trended: 0, flat: 0, totalMovePips: 0 },
};

// ── CONSECUTIVE LOSS BRAKE — TEMPORARY DEFENSE ────────────────────────────────
// consecutiveLosses: resets to 0 on any win. Increments on any loss/breakeven.
// defensiveMode: activates at 3 consecutive losses — raises EMA gate to 2.5p.
// ONLY effect: BUY/SELL gate requires emaDistance > 2.5 (vs normal 1.8) while active.
// Resets immediately on next win. NEVER affects exits, SL, TP, size, cooldown.
// Clearly labeled TEMPORARY DEFENSE — not a permanent threshold change.
let consecutiveLosses = 0;
let defensiveMode     = false;

// ── TRADE ENTRY SNAPSHOT — FORENSICS TELEMETRY ONLY ──────────────────────────
// activeEntrySnapshot[symbol]: set at trade open with fullSnapshot + fingerprint + side.
// tradeEntrySnapshot[tradeId]: linked from activeEntrySnapshot on first manageTrades tick.
// Emitted as trade_forensics event at close — enables winner vs loser comparison.
// NEVER read by any strategy, filter, or risk logic.
const activeEntrySnapshot = {};  // symbol → entry condition snapshot
const tradeEntrySnapshot  = {};  // tradeId → entry condition snapshot

// ── TRADE QUALITY COUNTERS — TELEMETRY ONLY ───────────────────────────────────
// tradePlusTwoPips[tradeId]:    true once trade ever reaches +2.0 pips
// tradeInstantAdverse[tradeId]: true if FIRST manageTrades tick shows pips < 0
// qualityCounters: all-time aggregate — printed every 5 min as TRADE QUALITY section
const tradePlusTwoPips    = {};
const tradeInstantAdverse = {};
const qualityCounters     = {
  total:          0,   // total trades closed
  reachedPlusTwo: 0,   // # that ever hit +2p before closing
  instantAdverse: 0,   // # where first pip reading was already negative
};

// ── HARD vs RELAXED PERFORMANCE — TELEMETRY ONLY ─────────────────────────────
// Independent closed-trade statistics by the entry gate that was recorded at
// entry. These counters never participate in entry, exit, risk, or sizing logic.
const gatePerformanceCounters = {
  HARD:    { total: 0, wins: 0, losses: 0, totalPips: 0, totalMFE: 0, totalMAE: 0 },
  RELAXED: { total: 0, wins: 0, losses: 0, totalPips: 0, totalMFE: 0, totalMAE: 0 },
};

// ── ALMOST TRADE FORENSICS — TELEMETRY ONLY ──────────────────────────────────
// Stores setups that reach passCount >= 4 gate conditions but do NOT become trades.
// 15-min delayed price check measures what the market did → evidence for which
// failing condition is blocking future winners vs protecting capital.
// almostTradeSignals: atId → pending almost-trade payload awaiting price check
// almostTradeCounters: per-condition aggregate from resolved 15-min outcomes
const almostTradeSignals  = {};
const almostTradeCounters = {};  // populated lazily when conditions first appear

// ── BLOCKED SIGNAL OUTCOME — TELEMETRY ONLY ──────────────────────────────────
// 15-min delayed price check after a signal was filtered.
// signalId → { signalId, symbol, blockType, blockTime, blockPrice }
const blockedSignals = {};

// ── STRATEGY DRIFT DETECTOR — TELEMETRY ONLY ─────────────────────────────────
// Rolling window of last 20 closed trades. Emits alert if win rate deviates
// >20% from all-time. NO auto-adjustment — observation only.
const driftWindow    = [];
const allTimeRolling = { wins: 0, total: 0, totalPips: 0 };

// ── UTILITY ───────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pipMultiplier(symbol) {
  return symbol.includes("JPY") ? 0.01 : 0.0001;
}

// ── SESSION CLASSIFICATION — TELEMETRY ONLY ──────────────────────────────────
// Standard forex session windows (UTC)
function classifySession(hourUTC) {
  if (hourUTC >= 21 || hourUTC < 3)  return "DEAD_ZONE";   // 21:00-03:00 low liquidity
  if (hourUTC >= 3  && hourUTC < 7)  return "ASIA";         // 03:00-07:00 Tokyo peak
  if (hourUTC >= 7  && hourUTC < 12) return "LONDON";       // 07:00-12:00 London open
  if (hourUTC >= 12 && hourUTC < 17) return "OVERLAP";      // 12:00-17:00 London + NY
  return "NEW_YORK";                                          // 17:00-21:00 NY afternoon
}

// ── REGIME BUCKET CLASSIFIERS — TELEMETRY ONLY ───────────────────────────────
function volatilityBucket(atrPips) {
  if (atrPips < 5)  return "LOW_VOL";
  if (atrPips < 12) return "MEDIUM_VOL";
  return "HIGH_VOL";
}

function trendBucket(emaDistance) {
  if (emaDistance < 2) return "WEAK_TREND";
  if (emaDistance < 5) return "MEDIUM_TREND";
  return "STRONG_TREND";
}

function spreadBucketLabel(spread) {
  if (spread < 0.5) return "TIGHT";
  if (spread < 1.0) return "NORMAL";
  if (spread < 1.5) return "WIDE";
  return "EXTREME";
}

function compressionBucket(candleStrength) {
  if (candleStrength < 0.2) return "HIGH_COMPRESSION";
  if (candleStrength < 0.4) return "MEDIUM_COMPRESSION";
  return "LOW_COMPRESSION";
}

// ── SPREAD PERCENTILE — TELEMETRY ONLY ───────────────────────────────────────
function recordSpread(symbol, spread) {
  if (!spreadHistory[symbol]) spreadHistory[symbol] = [];
  spreadHistory[symbol].push(spread);
  if (spreadHistory[symbol].length > 200) spreadHistory[symbol].shift();
}

function getSpreadPercentile(symbol, spread) {
  const hist = spreadHistory[symbol] || [];
  if (hist.length < 5) return "NORMAL";
  const below = hist.filter(s => s <= spread).length;
  const pct   = (below / hist.length) * 100;
  if (pct < 50) return "NORMAL";
  if (pct < 75) return "ELEVATED";
  if (pct < 90) return "HIGH";
  return "EXTREME";
}

// ── STRATEGY DRIFT DETECTOR — TELEMETRY ONLY ─────────────────────────────────
// Called after every trade close. Emits strategy_drift_alert if rolling 20-trade
// win rate deviates >20% from all-time. Also drives NEGATIVE_EDGE_ALERT and
// CONSECUTIVE LOSS BRAKE. NO auto-adjustment to exits/SL/TP/size.
function recordClosedTrade({ win, pips, mfe, mae, duration }) {
  allTimeRolling.total++;
  allTimeRolling.totalPips += (pips || 0);
  if (win) allTimeRolling.wins++;

  driftWindow.push({ win, pips: pips || 0, mfe: mfe || 0, mae: mae || 0, duration: duration || 0 });
  if (driftWindow.length > 20) driftWindow.shift();

  // ── CONSECUTIVE LOSS BRAKE — TEMPORARY DEFENSE ──────────────────────────
  // Reset on win. Activate defensiveMode after 3 consecutive losses.
  // Gate effect happens in strategy() — NOT here.
  if (win) {
    if (consecutiveLosses > 0 || defensiveMode) {
      console.log(`[DEFENSE RESET] Win after ${consecutiveLosses} consecutive loss(es) — defense mode cleared`);
      logEvent({ type: "defense_mode_cleared", consecutiveLosses });
    }
    consecutiveLosses = 0;
    defensiveMode     = false;
  } else {
    consecutiveLosses++;
    if (consecutiveLosses >= 3 && !defensiveMode) {
      defensiveMode = true;
      console.log(`[DEFENSE MODE ACTIVATED] ${consecutiveLosses} consecutive losses — EMA gate raised to 2.5p until next win`);
      logEvent({ type: "defense_mode_activated", consecutiveLosses });
    }
  }

  // ── STRATEGY DRIFT DETECTOR ──────────────────────────────────────────────
  if (driftWindow.length >= 10 && allTimeRolling.total >= 20) {
    const windowWins = driftWindow.filter(t => t.win).length;
    const windowWR   = windowWins / driftWindow.length;
    const allWR      = allTimeRolling.wins / allTimeRolling.total;
    const drift      = Math.abs(windowWR - allWR);

    if (drift > 0.20) {
      const windowAvgPips = driftWindow.reduce((s, t) => s + t.pips, 0) / driftWindow.length;
      const allAvgPips    = allTimeRolling.totalPips / allTimeRolling.total;
      logEvent({
        type:           "strategy_drift_alert",
        windowWinRate:  parseFloat((windowWR * 100).toFixed(1)),
        allTimeWinRate: parseFloat((allWR    * 100).toFixed(1)),
        driftPct:       parseFloat((drift    * 100).toFixed(1)),
        windowAvgPips:  parseFloat(windowAvgPips.toFixed(2)),
        allTimeAvgPips: parseFloat(allAvgPips.toFixed(2)),
        windowSize:     driftWindow.length,
        allTimeTotal:   allTimeRolling.total,
      });
      console.log(`[DRIFT ALERT] windowWR=${(windowWR*100).toFixed(1)}% allWR=${(allWR*100).toFixed(1)}% drift=${(drift*100).toFixed(1)}%`);
    }
  }

  // ── NEGATIVE EDGE DETECTOR — TELEMETRY ONLY ─────────────────────────────
  // If rolling 10-trade WR < 25% AND avg MFE/MAE ratio < 0.5:
  // emits NEGATIVE_EDGE_ALERT — dashboard only, NO automatic shutdown.
  // MFE/MAE < 0.5 means avg winning peak < half the avg adverse excursion —
  // trades never develop positive excursion before reversing.
  if (driftWindow.length >= 10) {
    const last10      = driftWindow.slice(-10);
    const l10WR       = last10.filter(t => t.win).length / 10;
    const l10MFE      = last10.reduce((s, t) => s + (t.mfe || 0), 0) / 10;
    const l10MAE      = last10.reduce((s, t) => s + Math.abs(t.mae || 0), 0) / 10;
    const mfeMaeRatio = l10MAE > 0 ? parseFloat((l10MFE / l10MAE).toFixed(2)) : 9.99;
    if (l10WR < 0.25 && mfeMaeRatio < 0.5) {
      logEvent({
        type:         "NEGATIVE_EDGE_ALERT",
        rolling10WR:  parseFloat((l10WR * 100).toFixed(1)),
        rolling10MFE: parseFloat(l10MFE.toFixed(2)),
        rolling10MAE: parseFloat(l10MAE.toFixed(2)),
        mfeMaeRatio,
        totalTrades:  allTimeRolling.total,
      });
      console.log(`[NEGATIVE_EDGE_ALERT] Rolling-10 WR=${(l10WR*100).toFixed(1)}% MFE/MAE=${mfeMaeRatio} — review trade quality on dashboard`);
    }
  }
}

// ── BLOCKED OUTCOME CHECKER — TELEMETRY ONLY ─────────────────────────────────
// Runs each main loop cycle. For blocked signals older than 15 min, fetches
// current price and emits blocked_outcome showing what the market did after
// the filter fired. Purpose: measure whether filters protect or destroy edge.
// NO strategy logic reads blocked_outcome events.
async function checkBlockedOutcomes() {
  const now           = Date.now();
  const DELAY_MS      = 15 * 60 * 1000;
  const EARLY_DELAY_MS = 3 * 60 * 1000;
  let   processed      = 0;
  let   earlyProcessed = 0;

  // ── 3-MIN EARLY CHECK — TELEMETRY ONLY ──────────────────────────────────
  // Fires once per signal (guarded by earlyChecked flag) between 3–15 min after block.
  // Logs blocked_outcome_3min events — faster feedback than the 15-min full check.
  // For exhaustion blocks: checks whether price moved in the blocked trade direction
  // (continuedTrend / exhaustionRecovery fields) — measures filter false-positive rate.
  // NEVER reads or modifies any strategy state. Signal remains in blockedSignals
  // for the 15-min full check regardless of earlyChecked status.
  for (const [, b] of Object.entries(blockedSignals)) {
    if (b.earlyChecked)                           continue;
    if (now - b.blockTime < EARLY_DELAY_MS)       continue;
    if (now - b.blockTime >= DELAY_MS)            continue; // 15-min loop handles these
    if (earlyProcessed >= 3)                      break;

    try {
      const price = await getLiveBrokerPort().getPrice(b.symbol);
      const ask     = parseFloat(price.asks?.[0]?.price);
      const bid     = parseFloat(price.bids?.[0]?.price);
      if (!Number.isFinite(ask) || !Number.isFinite(bid) || ask < bid) throw new Error("telemetry_price_unavailable");
      const midNow  = (ask + bid) / 2;
      const pipMult = pipMultiplier(b.symbol);
      const rawMove = (midNow - b.blockPrice) / pipMult;
      const absPips = parseFloat(Math.abs(rawMove).toFixed(2));

      const earlyPayload = {
        type:             "blocked_outcome_3min",
        signalId:         b.signalId,
        symbol:           b.symbol,
        blockType:        b.blockType,
        blockPrice:       b.blockPrice,
        currentPrice:     parseFloat(midNow.toFixed(5)),
        absoluteMovePips: absPips,
        rawMovePips:      parseFloat(rawMove.toFixed(2)),
        minutesElapsed:   parseFloat(((now - b.blockTime) / 60000).toFixed(1)),
      };

      // EXHAUSTION RECOVERY — did price continue in the intended trade direction?
      // trendDir stored at block time: "up" = M5 was bullish, "down" = bearish.
      // > 2p continuation = exhaustionRecovery:true → filter may have been wrong.
      if (b.blockType === "exhaustion_block" && b.trendDir) {
        const continuedTrend = b.trendDir === "up" ? rawMove > 2.0 : rawMove < -2.0;
        earlyPayload.trendDir           = b.trendDir;
        earlyPayload.continuedTrend     = continuedTrend;
        earlyPayload.exhaustionRecovery = continuedTrend;
      }

      logEvent(earlyPayload);
      b.earlyChecked = true;
      earlyProcessed++;
    } catch (_) {
      b.earlyChecked = true; // prevent retry spin on persistent API errors
    }
  }

  // ── 15-MIN FULL CHECK ────────────────────────────────────────────────────
  for (const [id, b] of Object.entries(blockedSignals)) {
    if (now - b.blockTime < DELAY_MS) continue;
    if (processed >= 5) break; // cap API calls per cycle

    try {
      const price = await getLiveBrokerPort().getPrice(b.symbol);
      const ask     = parseFloat(price.asks?.[0]?.price);
      const bid     = parseFloat(price.bids?.[0]?.price);
      if (!Number.isFinite(ask) || !Number.isFinite(bid) || ask < bid) throw new Error("telemetry_price_unavailable");
      const midNow  = (ask + bid) / 2;
      const pipMult = pipMultiplier(b.symbol);
      const rawMove = (midNow - b.blockPrice) / pipMult;
      const absPips = parseFloat(Math.abs(rawMove).toFixed(2));

      logEvent({
        type:             "blocked_outcome",
        signalId:         b.signalId,
        symbol:           b.symbol,
        blockType:        b.blockType,
        blockPrice:       b.blockPrice,
        currentPrice:     parseFloat(midNow.toFixed(5)),
        absoluteMovePips: absPips,
        rawMovePips:      parseFloat(rawMove.toFixed(2)),
        minutesElapsed:   parseFloat(((now - b.blockTime) / 60000).toFixed(1)),
        wouldHaveOutcome: absPips > 1.0 ? "MOVED" : "STAGNANT",
      });

      // FILTER EFFECTIVENESS — TELEMETRY ONLY
      // Tallies per-type post-block market moves. > 5p = market trended after block.
      if (b.blockType === "exhaustion_block" || b.blockType === "spread_edge_block") {
        const key = b.blockType === "exhaustion_block" ? "exhaustion" : "spread_edge";
        const eff = filterEffectivenessCounters[key];
        eff.blocked++;
        eff.totalMovePips += absPips;
        if (absPips > 5) eff.trended++;
        else             eff.flat++;
      }

      processed++;
    } catch (_) {
      // silent — telemetry failure never affects bot
    }
    delete blockedSignals[id];
  }
}

// ── ALMOST TRADE OUTCOME CHECKER — TELEMETRY ONLY ────────────────────────────
// Runs each main loop cycle. For almost-trade signals older than 15 min, fetches
// price and emits almost_trade_outcome showing what the market did after the near-miss.
// Per-condition counters updated for periodic printer BLOCKED WINNERS section.
// ZERO strategy impact. NO strategy logic reads these results — pure observation.
async function checkAlmostTradeOutcomes() {
  const now      = Date.now();
  const DELAY_MS = 15 * 60 * 1000;
  let   processed = 0;

  for (const [id, at] of Object.entries(almostTradeSignals)) {
    if (now - at.decisionTime < DELAY_MS) continue;
    if (processed >= 5)                   break;
    if (!at.decisionPrice)               { delete almostTradeSignals[id]; continue; }

    try {
      const price = await getLiveBrokerPort().getPrice(at.symbol);
      const ask    = parseFloat(price.asks?.[0]?.price);
      const bid    = parseFloat(price.bids?.[0]?.price);
      if (!Number.isFinite(ask) || !Number.isFinite(bid) || ask < bid) throw new Error("telemetry_price_unavailable");
      const midNow = (ask + bid) / 2;
      const pm     = pipMultiplier(at.symbol);

      // rawMove: positive = price went up vs decision price
      const rawMove = (midNow - at.decisionPrice) / pm;
      // dirMove: positive = price moved in the intended trade direction
      const dirMove     = at.direction === "buy" ? rawMove : -rawMove;
      const dirMovePips = parseFloat(dirMove.toFixed(2));

      const directionCorrect = dirMove > 0;
      const reached2p        = dirMove >= 2.0;
      const reached4p        = dirMove >= 4.0;
      const reached6p        = dirMove >= 6.0;
      const adverseMovePips  = parseFloat(Math.max(0, -dirMove).toFixed(2));

      logEvent({
        type:             "almost_trade_outcome",
        atId:             at.atId,
        signalId:         at.signalId,
        symbol:           at.symbol,
        direction:        at.direction,
        failedConditions: at.failedConditions,
        passCount:        at.passCount,
        session:          at.session,
        rawMovePips:      parseFloat(rawMove.toFixed(2)),
        maxMovePips:      dirMovePips,
        adverseMovePips,
        directionCorrect,
        reached2p, reached4p, reached6p,
        minutesElapsed:   parseFloat(((now - at.decisionTime) / 60000).toFixed(1)),
        emaDistance:      at.emaDistance,
        candleStrength:   at.candleStrength,
        spread:           at.spread,
        trendBucket:      at.trendBucket,
        volatilityBucket: at.volatilityBucket,
      });

      // Update in-memory counters per failing condition — for periodic BLOCKED WINNERS printer
      for (const fc of (at.failedConditions || [])) {
        if (!almostTradeCounters[fc]) {
          almostTradeCounters[fc] = { total: 0, reached2p: 0, reached4p: 0, reached6p: 0, totalMovePips: 0, correctDir: 0 };
        }
        almostTradeCounters[fc].total++;
        if (reached2p)        almostTradeCounters[fc].reached2p++;
        if (reached4p)        almostTradeCounters[fc].reached4p++;
        if (reached6p)        almostTradeCounters[fc].reached6p++;
        if (directionCorrect) almostTradeCounters[fc].correctDir++;
        almostTradeCounters[fc].totalMovePips += Math.abs(dirMovePips);
      }

      processed++;
    } catch (_) {
      // silent — telemetry failure never affects bot
    }
    delete almostTradeSignals[id];
  }
}

// ── CANDLE DATA ───────────────────────────────────────────────────────────────

function formatOandaResponseBody(body) {
  if (body == null || body === "") return "<empty>";
  if (typeof body === "string") return body.slice(0, 2000);
  try {
    return JSON.stringify(body).slice(0, 2000);
  } catch (_) {
    return String(body).slice(0, 2000);
  }
}

async function getCandles(symbol, count = 100, granularity = MAIN_TIMEFRAME) {
  const requestStartedAt = Date.now();
  const requestMeta = { symbol, timeframe: granularity, countRequested: count, timeoutMs: OANDA_CANDLES_TIMEOUT_MS, brokerBoundary: "LIVE_GATEWAY" };
  try {
    const candles = await getLiveBrokerPort().getCandles(symbol, granularity, count);
    if (!Array.isArray(candles)) throw new Error("OANDA candles response is missing a candles array");
    const lastTimestamp = candles[candles.length - 1]?.time || null;
    const durationMs = Date.now() - requestStartedAt;
    console.log(`[OANDA_CANDLES] symbol=${symbol} timeframe=${granularity} countRequested=${count} candles=${candles.length} lastTimestamp=${lastTimestamp || "<none>"} durationMs=${durationMs}`);
    logEvent({ type: "candle_fetch_success", ...requestMeta, candlesCount: candles.length, lastTimestamp, durationMs });
    return candles;
  } catch (err) {
    const durationMs = Date.now() - requestStartedAt;
    console.error(`[OANDA_CANDLES_ERROR] symbol=${symbol} timeframe=${granularity} countRequested=${count} durationMs=${durationMs} message=${err.message || String(err)}`);
    logEvent({ type: "candle_fetch_error", ...requestMeta, message: err.message || String(err), code: err.code || null, durationMs });
    throw err;
  }
}

function ema(data, period) {
  const k = 2 / (period + 1);
  let emaArray = [data[0]];
  for (let i = 1; i < data.length; i++) {
    emaArray.push(data[i] * k + emaArray[i - 1] * (1 - k));
  }
  return emaArray;
}

function calculateATR(candles, period = 14) {
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const high      = parseFloat(candles[i].mid.h);
    const low       = parseFloat(candles[i].mid.l);
    const prevClose = parseFloat(candles[i - 1].mid.c);
    const tr = Math.max(
      high - low,
      Math.abs(high - prevClose),
      Math.abs(low  - prevClose),
    );
    trs.push(tr);
  }
  const recent = trs.slice(-period);
  return recent.reduce((a, b) => a + b, 0) / recent.length;
}

function bullishCandle(candle) {
  return parseFloat(candle.mid.c) > parseFloat(candle.mid.o);
}

function bearishCandle(candle) {
  return parseFloat(candle.mid.c) < parseFloat(candle.mid.o);
}

function candleBodySize(candle) {
  return Math.abs(parseFloat(candle.mid.c) - parseFloat(candle.mid.o));
}

// ── CALIBRATION v2: Neutral candle helpers ────────────────────────────────────
// Body-to-range ratio measures how "decisive" a candle is. A doji/inside bar
// (body < 40% of high-low range) is indecision, not counter-trend — it should
// not block an otherwise aligned entry. Only strongly counter-directional bars
// (body ≥ 40% of range AND wrong direction) now block.
// Used ONLY for M5 last candle and M1 prev candle confirmation.
// Core M1 current candle and all trend conditions remain strict.
function candleBodyRatio(candle) {
  const body  = Math.abs(parseFloat(candle.mid.c) - parseFloat(candle.mid.o));
  const range = Math.max(parseFloat(candle.mid.h) - parseFloat(candle.mid.l), 0.000001);
  return body / range;
}

function bullishOrNeutralCandle(candle) {
  // Passes: green candle OR doji/indecision (body < 40% of range)
  // Blocks: strongly bearish candle (red + body ≥ 40% of range)
  return bullishCandle(candle) || candleBodyRatio(candle) < 0.40;
}

function bearishOrNeutralCandle(candle) {
  // Passes: red candle OR doji/indecision (body < 40% of range)
  // Blocks: strongly bullish candle (green + body ≥ 40% of range)
  return bearishCandle(candle) || candleBodyRatio(candle) < 0.40;
}

// ── ACCOUNT DATA ──────────────────────────────────────────────────────────────

async function getOpenTrades() {
  try {
    const trades = await getLiveBrokerPort().getOpenTrades();
    if (!Array.isArray(trades)) throw new Error("oanda_open_trades_payload_invalid");
    return trades;
  } catch (err) {
    console.log("Open trades error", err.message);
    throw new Error("oanda_open_trades_unavailable", { cause: err });
  }
}

async function hasOpenTrade(symbol) {
  const trades = await getOpenTrades();
  return trades.some((trade) => trade.instrument === symbol);
}

// REAL SPREAD FILTER
// Side effect: updates lastMidPrice[symbol] and spreadHistory — TELEMETRY ONLY
async function getSpread(symbol) {
  try {
    const price = await getLiveBrokerPort().getPrice(symbol);
    const ask = Number(price?.asks?.[0]?.price);
    const bid = Number(price?.bids?.[0]?.price);
    if (!Number.isFinite(ask) || !Number.isFinite(bid) || ask <= 0 || bid <= 0 || ask < bid) throw new Error("oanda_pricing_payload_invalid");
    lastMidPrice[symbol] = (ask + bid) / 2;
    const spreadPips = (ask - bid) / pipMultiplier(symbol);
    if (!Number.isFinite(spreadPips) || spreadPips < 0) throw new Error("oanda_spread_invalid");
    recordSpread(symbol, spreadPips);
    return spreadPips;
  } catch (err) {
    console.log(`Spread error ${symbol}`, err.message);
    throw new Error(`oanda_spread_unavailable_${symbol}`, { cause: err });
  }
}

async function getBalance() {
  try {
    const account = await getLiveBrokerPort().getAccount();
    const balance = Number(account?.balance);
    if (!Number.isFinite(balance) || balance <= 0) throw new Error("oanda_balance_payload_invalid");
    return balance;
  } catch (err) {
    console.log("Balance error", err.message);
    throw new Error("oanda_balance_unavailable", { cause: err });
  }
}

async function getAccountInfo() {
  try {
    const account = await getLiveBrokerPort().getAccount();
    const balance = Number(account?.balance);
    const marginUsed = Number(account?.marginUsed);
    if (!Number.isFinite(balance) || balance <= 0 || !Number.isFinite(marginUsed) || marginUsed < 0) throw new Error("oanda_account_summary_payload_invalid");
    return { balance, marginUsed };
  } catch (err) {
    console.log("Account info error", err.message);
    throw new Error("oanda_account_info_unavailable", { cause: err });
  }
}

function calculateUnits(balance, stopLossPips, symbol) {
  // Legacy approximation retained only for the current legacy strategy.
  // Reject invalid inputs; never manufacture a minimum one-unit position.
  if (!Number.isFinite(balance) || balance <= 0 ||
      !Number.isFinite(stopLossPips) || stopLossPips <= 0 ||
      typeof symbol !== "string" || !symbol.includes("_")) {
    throw new Error("position_size_inputs_invalid");
  }
  const riskAmount      = balance * RISK_PERCENT;
  const pipValuePerUnit = symbol.includes("JPY") ? 0.01 : 0.0001;
  const units           = Math.floor(riskAmount / (stopLossPips * pipValuePerUnit));
  if (!Number.isSafeInteger(units) || units < 1) throw new Error("calculated_position_size_below_minimum");
  return units;
}

async function placeTrade(symbol, side, units, slPips, tpPips) {
  throw new Error("legacy_place_trade_disabled_ai_core_only");
}

async function closeTrade(tradeId) {
  throw new Error("legacy_close_trade_disabled_ai_core_only");
}

// ── MANAGE TRADES ─────────────────────────────────────────────────────────────

async function manageTrades() {
  throw new Error("legacy_trade_management_disabled_ai_core_only");
}

// ── STRATEGY ──────────────────────────────────────────────────────────────────

async function strategy(symbol) {
  throw new Error("legacy_strategy_disabled_central_ai_core_is_authority");
} // strategy()

// ── MAIN BOT LOOP ─────────────────────────────────────────────────────────────

let centralAICoreRuntime = null;
async function initializeCentralAICore() {
  if (centralAICoreRuntime) return centralAICoreRuntime;
  if (!telemetryDb) throw new Error("central_ai_telemetry_database_required");
  // Reuse the Live-owned gateway already used by startup close recovery.
  // The supervisor runs this same idempotent migration set before spawning
  // Live. Recheck from the execution process as a hard dependency so a direct
  // start cannot bypass PostgreSQL schema readiness.
  if (/^postgres(?:ql)?:\/\//i.test(String(process.env.DATABASE_URL || ""))) {
    if (!telemetryDb?._pool) throw new Error("central_ai_postgres_pool_unavailable_for_migrations");
    const { ensureSchema } = require("./telemetry/migrations/autoMigrate");
    const migration = await ensureSchema(telemetryDb._pool);
    if (migration.ok !== true) throw new Error("central_ai_postgres_schema_migration_failed");
    console.log(`[AI CORE] PostgreSQL schema ready; applied=${migration.applied.length}, skipped=${migration.skipped.length}`);
  }
  const brokerPort = getLiveBrokerPort();
  const { createCentralLiveRuntime } = require("./ai-core/integrations/central-live-runtime");
  centralAICoreRuntime = await createCentralLiveRuntime({
    db: telemetryDb,
    brokerPort,
    env: process.env,
    accountId: ACCOUNT_ID,
    symbols: SYMBOLS.filter(symbol => !DISABLED_SYMBOLS.includes(symbol)),
    timeframe: MAIN_TIMEFRAME,
    recordEvent: async (event) => {
      const persisted = await logEvent({ ...event, botId: "FOREX_ENGINE_PRO" });
      if (persisted === false) throw new Error("central_ai_telemetry_persistence_failed");
    },
    beginCloseIntent,
    markCloseIntentResult,
    commitTradeClose,
    canWriteNonCritical: async () => (await storageBudget.getUsage()).allowNonCriticalWrites === true,
  });
  console.log(`[AI CORE] Mandatory central authority ready; execution environment=${centralAICoreRuntime.executionEnvironment}`);
  return centralAICoreRuntime;
}

async function runBot() {
  // No legacy strategy fallback: Live cannot enter its loop without the central AI Core.
  await initializeCloseRecovery();
  await initializeLiveTelemetryReconciler();
  const aiCore = await initializeCentralAICore();
  while (true) {
    try {
      const now = new Date();
      const day = now.getUTCDay();
      const hour = now.getUTCHours();
      if (day === 6 || (day === 0 && hour < 21)) {
        console.log("FOREX CLOSED");
        await sleep(600000);
        continue;
      }

      const cycle = await aiCore.runCycle({ allowEntries: closeRecoveryReady });
      console.log("[AI CORE] Central decision cycle", JSON.stringify(cycle));
      await checkBlockedOutcomes();
      await checkAlmostTradeOutcomes();
      await sleep(5000);
    } catch (err) {
      // Fail closed. No legacy decision fallback is permitted.
      console.error("[AI CORE] Central cycle failed; no legacy fallback", err.message);
      await sleep(10000);
    }
  }
}

// ── BLOCK SUMMARY PRINTER — TELEMETRY ONLY ───────────────────────────────────
// Prints rolling block counters every 5 minutes.
// Counters are NEVER read by any strategy, filter, or risk logic.
// Sole purpose: surface dominant choke points for human review before optimization.
function startBlockSummaryPrinter() {
  setInterval(() => {
    // PRE-FILTER BLOCKS — fires before M5/M1 analysis
    console.log("===== BLOCK SUMMARY (PRE-FILTER) =====");
    console.log(`spread_block:      ${blockCounters.spread_block}`);
    console.log(`spread_edge_block: ${blockCounters.spread_edge_block}`);
    console.log(`exhaustion_block:  ${blockCounters.exhaustion_block}`);
    console.log(`pullback_block:    ${blockCounters.pullback_block}`);
    console.log(`cooldown_block:    ${blockCounters.cooldown_block}`);
    console.log(`correlation_block: ${blockCounters.correlation_block}`);
    console.log(`margin_block:      ${blockCounters.margin_block}`);
    console.log("======================================");

    // CONDITION-GATE BLOCKS — fires after all pre-filters pass, at entry gate
    // Non-zero = signals reached the gate but a specific condition failed
    const cgKeys = Object.keys(conditionBlockCounters).sort(
      (a, b) => conditionBlockCounters[b] - conditionBlockCounters[a]
    );
    if (cgKeys.length > 0) {
      console.log("===== BLOCK SUMMARY (GATE CONDITIONS) =====");
      for (const k of cgKeys) {
        console.log(`  ${k}: ${conditionBlockCounters[k]}`);
      }
      console.log("===========================================");
    }

    // GATE_PASS_RATE — per-condition pass rate since last restart
    if (gatePassCounters.total > 0) {
      const pct = (n) => (n / gatePassCounters.total * 100).toFixed(0) + "%";
      console.log("===== GATE_PASS_RATE =====");
      console.log(`  evaluations:  ${gatePassCounters.total}`);
      console.log(`  m5_trend:     ${pct(gatePassCounters.m5_trend)}   (buy or sell M5 EMA20>EMA50)`);
      console.log(`  m5_candle:    ${pct(gatePassCounters.m5_candle)}   (M5 last bar non-reversal)`);
      console.log(`  m5_close:     ${pct(gatePassCounters.m5_close)}   (M5 close on correct EMA side)`);
      console.log(`  m5_ema:       ${pct(gatePassCounters.m5_ema)}   (EMA dist > 1.8p)`);
      console.log(`  m5_strength:  ${pct(gatePassCounters.m5_strength)}   (candle body > 12% ATR)`);
      console.log(`  m1_trend:     ${pct(gatePassCounters.m1_trend)}   (M1 EMA9 aligned)`);
      console.log(`  m1_candle:    ${pct(gatePassCounters.m1_candle)}   (M1 current candle directional)`);
      console.log(`  m1_prev:      ${pct(gatePassCounters.m1_prev)}   (M1 prev bar non-reversal)`);
      console.log(`  m1_close:     ${pct(gatePassCounters.m1_close)}   (M1 close on correct EMA9 side)`);
      console.log(`  any_signal:   ${pct(gatePassCounters.any_signal)}   (full gate pass — trade eligible)`);
      console.log("==========================");
    }

    // PRE_FILTER_PASS_RATE — full funnel from strategy() entry to trade placed
    if (preFilterCounters.evaluations > 0) {
      const pf = preFilterCounters;
      const pct = (n, d) => d > 0 ? (n / d * 100).toFixed(0) + "%" : "n/a";
      console.log("===== PRE_FILTER_PASS_RATE =====");
      console.log(`  evaluations:      ${pf.evaluations}  (past cooldown/correlation/disabled)`);
      console.log(`  spread_pass:      ${pct(pf.spread_pass, pf.evaluations)}  (${pf.spread_pass}/${pf.evaluations})`);
      console.log(`  exhaustion_pass:  ${pct(pf.exhaustion_pass, pf.spread_pass)}  of spread_pass (${pf.exhaustion_pass}/${pf.spread_pass})`);
      console.log(`  spread_edge_pass: ${pct(pf.spread_edge_pass, pf.exhaustion_pass)}  of exhaustion_pass (${pf.spread_edge_pass}/${pf.exhaustion_pass})`);
      console.log(`  gate_reached:     ${pct(pf.gate_reached, pf.spread_edge_pass)}  of spread_edge_pass (${pf.gate_reached}/${pf.spread_edge_pass})`);
      console.log(`  entry_allowed:    ${pct(pf.entry_allowed, pf.evaluations)}  overall  (${pf.entry_allowed}/${pf.evaluations} evals → trade)`);
      console.log("================================");
    }

    // FILTER EFFECTIVENESS — post-block market move by filter type
    const _printEff = (label, eff) => {
      if (eff.blocked === 0) return;
      const avgMove = (eff.totalMovePips / eff.blocked).toFixed(1);
      const trendPct = (eff.trended / eff.blocked * 100).toFixed(0);
      const flatPct  = (eff.flat     / eff.blocked * 100).toFixed(0);
      console.log(`  ${label}: blocked=${eff.blocked} trended(>5p)=${trendPct}% flat=${flatPct}% avg_move=${avgMove}p`);
    };
    if (filterEffectivenessCounters.exhaustion.blocked > 0 || filterEffectivenessCounters.spread_edge.blocked > 0) {
      console.log("===== FILTER EFFECTIVENESS (15-min post-block) =====");
      _printEff("exhaustion ", filterEffectivenessCounters.exhaustion);
      _printEff("spread_edge", filterEffectivenessCounters.spread_edge);
      console.log("====================================================");
    }

    // ── CAPITAL DEFENSE STATUS ───────────────────────────────────────────────
    // TEMPORARY DEFENSE — shows current defense mode state.
    // Zero effect when consecutiveLosses < 3.
    console.log("===== CAPITAL DEFENSE STATUS =====");
    if (defensiveMode) {
      console.log(`  MODE: ⚠ ACTIVE — ${consecutiveLosses} consecutive loss(es)`);
      console.log(`  EFFECT: EMA gate raised 1.8p → 2.5p until next win`);
    } else {
      console.log(`  MODE: NORMAL (consecutiveLosses=${consecutiveLosses})`);
    }
    console.log("===================================");

    // ── TRADE CLASSIFICATION AUDIT ───────────────────────────────────────────
    // SAFE / TELEMETRY VALIDATION — confirms filtered/blocked signals never
    // count as wins, losses, or executed trades in stats counters.
    // Architecture: stats.wins/losses/totalTrades are ONLY incremented inside
    // manageTrades() at 4 real close paths (PROFIT PROTECTION, MOMENTUM LOST,
    // EARLY EXIT, TIME EXIT). All filter blocks increment blockCounters only.
    const _totalBlocks = Object.values(blockCounters).reduce((s, v) => s + v, 0);
    console.log("===== TRADE CLASSIFICATION AUDIT =====");
    console.log(`  executed_trades:    ${stats.totalTrades}  (only real OANDA trade closes)`);
    console.log(`  wins:               ${stats.wins}`);
    console.log(`  losses:             ${stats.losses}`);
    console.log(`  filtered_signals:   ${_totalBlocks}  (NEVER affect stats — blockCounters only)`);
    console.log(`  -- filter breakdown --`);
    console.log(`  cooldown:           ${blockCounters.cooldown_block}`);
    console.log(`  spread:             ${blockCounters.spread_block}`);
    console.log(`  exhaustion:         ${blockCounters.exhaustion_block}`);
    console.log(`  correlation:        ${blockCounters.correlation_block}`);
    console.log(`  spread_edge:        ${blockCounters.spread_edge_block}`);
    console.log(`  pullback:           ${blockCounters.pullback_block}`);
    console.log(`  margin:             ${blockCounters.margin_block}`);
    console.log(`  VALIDATED: blocked/filtered signals never counted as losses ✓`);
    console.log("=======================================");

    // ── TRADE QUALITY SUMMARY ────────────────────────────────────────────────
    // TELEMETRY — aggregate quality metrics across all closed trades this session.
    if (qualityCounters.total > 0) {
      const qc = qualityCounters;
      const pct2p  = (qc.reachedPlusTwo / qc.total * 100).toFixed(0);
      const pctAdv = (qc.instantAdverse  / qc.total * 100).toFixed(0);
      const avgMFE = allTimeRolling.total > 0
        ? (driftWindow.reduce((s,t) => s + (t.mfe||0), 0) / driftWindow.length).toFixed(1)
        : "n/a";
      const avgMAE = allTimeRolling.total > 0
        ? (driftWindow.reduce((s,t) => s + Math.abs(t.mae||0), 0) / driftWindow.length).toFixed(1)
        : "n/a";
      const avgTimeToDd = driftWindow.filter(t => t.timeToDd != null).length > 0
        ? (driftWindow.filter(t => t.timeToDd != null).reduce((s,t) => s + t.timeToDd, 0) /
           driftWindow.filter(t => t.timeToDd != null).length).toFixed(1)
        : "n/a";
      console.log("===== TRADE QUALITY (all-time closed) =====");
      console.log(`  total_closed:       ${qc.total}`);
      console.log(`  reached_plus_2p:    ${pct2p}%  (${qc.reachedPlusTwo}/${qc.total})`);
      console.log(`  instant_adverse:    ${pctAdv}%  (${qc.instantAdverse}/${qc.total})`);
      console.log(`  avg_MFE (rolling):  ${avgMFE}p`);
      console.log(`  avg_MAE (rolling):  ${avgMAE}p`);
      console.log(`  (trade_forensics events in telemetry DB for full winner/loser breakdown)`);
      console.log("============================================");
    }

    // ── HARD vs RELAXED PERFORMANCE — TELEMETRY ONLY ────────────────────────
    // Independent closed-trade report by the entry gate recorded at entry.
    // These statistics are read-only and never affect strategy decisions.
    console.log("===== HARD vs RELAXED PERFORMANCE (closed trades) =====");
    for (const gate of ["HARD", "RELAXED"]) {
      const gs = gatePerformanceCounters[gate];
      const decidedTrades = gs.wins + gs.losses;
      const winRate = decidedTrades > 0 ? (gs.wins / decidedTrades * 100).toFixed(1) : "n/a";
      const avg = (value) => gs.total > 0 ? (value / gs.total).toFixed(2) : "n/a";
      console.log(
        `  ${gate.padEnd(7)}: total=${gs.total} wins=${gs.wins} losses=${gs.losses} ` +
        `WR=${winRate}% avgProfit=${avg(gs.totalPips)}p avgMFE=${avg(gs.totalMFE)}p avgMAE=${avg(gs.totalMAE)}p`
      );
    }
    console.log("======================================================");

    // ── TRAILING STOP TELEMETRY — READ-ONLY ─────────────────────────────────
    console.log("===== TRAILING STOP TELEMETRY =====");
    console.log(`  trailingActivated:         ${trailingTelemetryCounters.trailingActivated}`);
    console.log(`  trailingMoved:             ${trailingTelemetryCounters.trailingMoved}`);
    console.log(`  trailingBlockedAge:        ${trailingTelemetryCounters.trailingBlockedAge}`);
    console.log(`  trailingBlockedProfit:     ${trailingTelemetryCounters.trailingBlockedProfit}`);
    console.log(`  trailingBlockedImprovement: ${trailingTelemetryCounters.trailingBlockedImprovement}`);
    console.log("===================================");

    // ── BLOCKED WINNERS (ALMOST TRADE 15-min OUTCOMES) ───────────────────────
    // Shows which failing gate condition most often precedes a favorable market move.
    // High +4p% on a condition = that condition is blocking profitable setups.
    // TELEMETRY ONLY — zero effect on strategy or risk logic.
    const _atEntries = Object.entries(almostTradeCounters)
      .filter(([, v]) => v.total > 0)
      .sort(([, a], [, b]) => (b.reached4p / Math.max(b.total, 1)) - (a.reached4p / Math.max(a.total, 1)));
    if (_atEntries.length > 0) {
      console.log("===== BLOCKED WINNERS (almost_trade 15-min outcomes) =====");
      for (const [cond, v] of _atEntries) {
        const p2  = (v.reached2p / v.total * 100).toFixed(0);
        const p4  = (v.reached4p / v.total * 100).toFixed(0);
        const p6  = (v.reached6p / v.total * 100).toFixed(0);
        const avg = (v.totalMovePips / v.total).toFixed(1);
        const cd  = (v.correctDir   / v.total * 100).toFixed(0);
        console.log(`  ${cond.padEnd(9)}: n=${v.total} dir=${cd}% +2p=${p2}% +4p=${p4}% +6p=${p6}% avg=${avg}p`);
      }
      console.log("==========================================================");
    }
  }, 5 * 60 * 1000); // every 5 minutes — TELEMETRY ONLY
}

startBlockSummaryPrinter();
runBot().catch((error) => {
  console.error("[FATAL] Bot startup failed closed", error);
  process.exitCode = 1;
});
