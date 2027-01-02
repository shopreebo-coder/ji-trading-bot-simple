"use strict";

// FOREX ENGINE PRO — mandatory central AI Core Live process.
// This file intentionally contains no legacy trading strategy or fallback.
require("dotenv").config();
const axios = require("axios");
const { db, logEvent, commitTradeClose, beginCloseIntent, markCloseIntentResult, ensureCloseLifecycle } = require("./telemetry");

const API_KEY = process.env.OANDA_API_KEY;
const ACCOUNT_ID = process.env.OANDA_ACCOUNT_ID;
const OANDA_ENV = String(process.env.OANDA_ENV || process.env.OANDA_ENVIRONMENT || "practice").trim().toLowerCase();
if (!["practice", "live"].includes(OANDA_ENV)) {
  throw new Error("unsupported_oanda_environment_fail_closed");
}
const BASE_URL = OANDA_ENV === "live" ? "https://api-fxtrade.oanda.com" : "https://api-fxpractice.oanda.com";
const SYMBOLS = String(process.env.SYMBOLS || "EUR_USD,GBP_USD,USD_JPY,AUD_USD,USD_CHF,EUR_JPY").split(",").map(value => value.trim()).filter(Boolean);
const DISABLED_SYMBOLS = String(process.env.DISABLED_SYMBOLS || "").split(",").map(value => value.trim()).filter(Boolean);
const MAIN_TIMEFRAME = process.env.TIMEFRAME || "M5";
const RISK_PERCENT = Number(process.env.RISK_PERCENT || 0.0025);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let liveBrokerPort = null;
function getLiveBrokerPort() {
  if (liveBrokerPort) return liveBrokerPort;
  const { createOandaBrokerGateway } = require("./live/oanda-broker-gateway");
  liveBrokerPort = createOandaBrokerGateway({ http: axios, baseUrl: BASE_URL, accountId: ACCOUNT_ID, apiKey: API_KEY });
  return liveBrokerPort;
}

// Legacy order/strategy entrypoints are retained only as explicit fail-closed
// guards for callers from older modules. Central AI Core is the sole authority.
async function placeTrade() {
  throw new Error("legacy_place_trade_disabled_ai_core_only");
}
async function closeTrade() {
  throw new Error("legacy_close_trade_disabled_ai_core_only");
}
async function manageTrades() {
  throw new Error("legacy_trade_management_disabled_ai_core_only");
}
async function strategy() {
  throw new Error("legacy_strategy_disabled_central_ai_core_is_authority");
}

async function getCandles(symbol, timeframe = MAIN_TIMEFRAME) {
  return getLiveBrokerPort().getCandles(symbol, timeframe, 100);
}
async function getOpenTrades() { return getLiveBrokerPort().getOpenTrades(); }
async function getPrice(symbol) { return getLiveBrokerPort().getPrice(symbol); }
async function getAccount() { return getLiveBrokerPort().getAccount(); }

function calculateUnits() {
  throw new Error("legacy_position_sizing_disabled_ai_core_only");
}

async function checkBlockedOutcomes() {
  // Telemetry-only outcome polling; never produces a trade command.
  const rows = await db.all("SELECT symbol FROM events WHERE type = ? ORDER BY id DESC LIMIT 20", "trade_blocked");
  for (const row of rows) if (row.symbol) await getLiveBrokerPort().getPrice(row.symbol);
}
async function checkAlmostTradeOutcomes() {
  // Telemetry-only outcome polling; never produces a trade command.
  const rows = await db.all("SELECT symbol FROM events WHERE type = ? ORDER BY id DESC LIMIT 20", "almost_trade");
  for (const row of rows) if (row.symbol) await getLiveBrokerPort().getPrice(row.symbol);
}

let closeRecoveryReady = false;
let closeRecoveryRuntime = null;
async function initializeCloseRecovery() {
  await ensureCloseLifecycle();
  const brokerPort = getLiveBrokerPort();
  const { createOandaCloseRecoveryRuntime } = require("./ai-core/execution/oanda-close-recovery-runtime");
  closeRecoveryRuntime = createOandaCloseRecoveryRuntime({
    db, enabled: true,
    logger: event => console.log("[CLOSE RECOVERY]", JSON.stringify(event)),
    oanda: {
      getTransaction: id => brokerPort.getTransaction(id),
      getTransactionsSinceId: id => brokerPort.getTransactionsSinceId(id),
      getOpenTrades: () => brokerPort.getOpenTrades(),
    },
    commitTradeClose,
    markCloseIntentConfirmed: ({ intentId, transactionId }) => markCloseIntentResult({ intentId, status: "CONFIRMED", transactionId }),
    markCloseIntentResolved: ({ intentId, transactionId }) => markCloseIntentResult({ intentId, status: "RESOLVED", transactionId }),
    getCloseRecoverySnapshot: async ({ limit = 100 } = {}) => {
      const intents = await db.all(
        "SELECT intent_id, trade_id, status, broker_transaction_id, transaction_cursor FROM ai_core_close_intents WHERE status IN ('SUBMITTING','UNKNOWN','CONFIRMED') ORDER BY created_at ASC LIMIT ?",
        Math.max(1, Math.min(1000, Number(limit) || 100)),
      );
      const unresolvedTotal = Number((await db.get("SELECT COUNT(*) AS n FROM ai_core_close_intents WHERE status IN ('SUBMITTING','UNKNOWN','CONFIRMED')"))?.n || 0);
      const committingReconciliations = Number((await db.get("SELECT COUNT(*) AS n FROM ai_core_broker_reconciliation WHERE status='COMMITTING'"))?.n || 0);
      return { intents, unresolvedTotal, committingReconciliations, truncated: unresolvedTotal > intents.length };
    },
  });
  const state = await closeRecoveryRuntime.run();
  closeRecoveryReady = state.ready === true;
  if (!closeRecoveryReady) console.error("[CLOSE RECOVERY] Startup blocked", state.status, state.error || "unresolved close state");
  return state;
}

let centralAICoreRuntime = null;
async function initializeCentralAICore() {
  if (centralAICoreRuntime) return centralAICoreRuntime;
  if (!db) throw new Error("central_ai_telemetry_database_required");
  const brokerPort = getLiveBrokerPort();
  const { createCentralLiveRuntime } = require("./ai-core/integrations/central-live-runtime");
  centralAICoreRuntime = await createCentralLiveRuntime({
    db, brokerPort, env: process.env, accountId: ACCOUNT_ID,
    symbols: SYMBOLS.filter(symbol => !DISABLED_SYMBOLS.includes(symbol)),
    timeframe: MAIN_TIMEFRAME,
    recordEvent: async event => {
      const persisted = await logEvent({ ...event, botId: "FOREX_ENGINE_PRO" });
      if (persisted === false) throw new Error("central_ai_telemetry_persistence_failed");
    },
    beginCloseIntent, markCloseIntentResult, commitTradeClose,
  });
  console.log("[AI CORE] Mandatory central authority ready; execution environment=" + centralAICoreRuntime.executionEnvironment);
  return centralAICoreRuntime;
}

async function runBot() {
  // No legacy strategy fallback: Live cannot enter its loop without central AI Core.
  await initializeCloseRecovery();
  const aiCore = await initializeCentralAICore();
  while (true) {
    try {
      const cycle = await aiCore.runCycle({ allowEntries: closeRecoveryReady });
      console.log("[AI CORE] Central decision cycle", JSON.stringify(cycle));
      await checkBlockedOutcomes();
      await checkAlmostTradeOutcomes();
      await sleep(5000);
    } catch (error) {
      console.error("[AI CORE] Central cycle failed; no legacy fallback", error.message);
      await sleep(10000);
    }
  }
}

if (require.main === module) {
  runBot().catch(error => {
    console.error("[AI CORE] LIVE BOT NOT STARTED — fail closed:", error.message);
    process.exitCode = 1;
  });
}

module.exports = { getLiveBrokerPort, initializeCentralAICore, initializeCloseRecovery, runBot,
  placeTrade, closeTrade, manageTrades, strategy, getCandles, getOpenTrades, getPrice, getAccount,
  checkBlockedOutcomes, checkAlmostTradeOutcomes };
