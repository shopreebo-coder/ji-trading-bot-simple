"use strict";
/**
 * Telemetry API server + bot lifecycle manager
 * Railway start command:  node telemetry/server.js
 *
 * Spawns:  node index.js  (bot — never modified by this file)
 * Serves:  Express API  +  live SSE stream  +  dashboard HTML
 */

require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const PROCESS_STARTED_AT = new Date().toISOString();

const express    = require("express");
const path       = require("path");
const crypto     = require("crypto");
const { spawn }  = require("child_process");
const { db, emitter, logEvent, getLastId, backupDatabase, getDbStats, DATA_DIR, DATA_DIR_EXPLICIT, DB_PATH, USE_PG, storageBudget } = require("./index");
const { createAlertService, createAlertRateLimiter } = require("./alerts");
const { shadowLab, getShadowMode, setShadowMode, getShadowMemoryStats } = require("./shadowlab");
const { shadowM, getShadowMStats, getShadowMTrades, getShadowMTimeline } = require("./shadowm");
const { ShadowDMetaManager } = require("./managers/ShadowDMetaManager");
const { buildDMetaHandoff } = require("./managers/DMetaAdvisoryContract");

// ── SHADOW OS v2 — Sprint 4: live memory integration (flag-gated) ─────────────
// Kill switch: SHADOW_OS_MEMORY=off restores pre-Sprint-4 behavior exactly.
// Every hook below is best-effort — a memory-layer failure NEVER breaks trading.
const SHADOW_OS_MEMORY_ENABLED = (process.env.SHADOW_OS_MEMORY || "on").toLowerCase() !== "off";
const { LiveMemoryIntegration, ShadowLabManager, KnowledgeManager, SelectedEngineManager, SelectedAdvisor, TelemetryReconciler, ModuleStatusManager, RuntimeModuleRegistry, CooperativeManager } = require("./managers");
const cooperativeManager = new CooperativeManager();
const COOP_ENTRY_ENABLED = (process.env.COOP_ENTRY_ENABLED || "on").toLowerCase() === "on";
const COOP_ENTRY_HIGH_CONFIDENCE = Number.isFinite(Number(process.env.COOP_ENTRY_HIGH_CONFIDENCE))
  ? Number(process.env.COOP_ENTRY_HIGH_CONFIDENCE) : 0.8;
const memoryIntegration = new LiveMemoryIntegration({
  enabled:  SHADOW_OS_MEMORY_ENABLED,
  calledBy: "server.js",
});

// ── SHADOW OS v2 — Sprint 5: Shadow LAB research layer (flag-gated) ────────────
// Research-only measurement layer over the append-only event stream. The flag
// defaults OFF: when off the reconciler NEVER starts, so there is ZERO change to
// live trading (complete no-op). The read-only research endpoints below are
// always registered (purely additive) and report `researchEnabled` so callers
// know whether the tables are being actively populated. The manager instance is
// cheap to construct (no side effects, no timers until start()).
const SHADOW_LAB_RESEARCH_ENABLED = (process.env.SHADOW_LAB_RESEARCH || "on").toLowerCase() === "on";
const canWriteOptionalResearch = async () => {
  const usage = await storageBudget.getUsage();
  // Pause optional research once the 80% warning threshold is reached.
  // UNKNOWN is fail-closed. Critical trading/telemetry writes are unaffected.
  return usage.status === "NORMAL";
};
const shadowLabResearch = new ShadowLabManager({
  db,
  canWrite: canWriteOptionalResearch,
  logger: { info: (m) => console.log(m), error: (m) => console.error(m) },
});

// ── SHADOW OS v2 — Sprint 6: Knowledge Layer (READ-ONLY, flag-gated) ───────────
// Organizes MEASURED Shadow LAB research into versioned, immutable,
// provenance-stamped knowledge artifacts. Reads ONLY the shadow_* research tables
// and writes ONLY its own knowledge_* tables — it NEVER influences live, shadow,
// or risk decisions. The flag defaults OFF: when off the builder NEVER starts, so
// there is ZERO change to the process (complete no-op). The read-only endpoints
// below are always registered (purely additive) and report `knowledgeEnabled`.
const KNOWLEDGE_LAYER_ENABLED = (process.env.KNOWLEDGE_LAYER || "on").toLowerCase() === "on";
const knowledge = new KnowledgeManager({
  db,
  logger: { info: (m) => console.log(m), error: (m) => console.error(m) },
});

// ── SHADOW OS v2 — Selected Engine (READ-ONLY intelligence orchestration) ──────
// Aggregates the RECORDED opinions of every Shadow Engine (shadow_engine_evals)
// plus the Knowledge Layer into a normalized, ranked DecisionContext. It is a
// pure aggregation/orchestration layer: it NEVER trades and NEVER influences a
// live/shadow/risk decision. Engines + knowledge domains are AUTO-DISCOVERED, so
// adding Engine E/F/G or a new domain needs zero changes here. The flag defaults
// OFF: when off the background refresh NEVER starts (complete no-op). The
// read-only endpoints below are always registered and report `selectedEnabled`.
// Cooperation is enabled by default in production; SELECTED_ENGINE=off remains
// the explicit kill switch. The engine is read-only and entry policy remains
// fail-open when its evidence is unavailable.
const SELECTED_ENGINE_ENABLED  = (process.env.SELECTED_ENGINE  || "on").toLowerCase() === "on";
// Shadow D Meta — post-entry position analysis layer (advisory only, fail-safe)
const SHADOW_D_META_ENABLED    = (process.env.SHADOW_D_META    || "on").toLowerCase() !== "off";
const selectedEngine = new SelectedEngineManager({
  db,
  shadowLab: shadowLabResearch, // read-only expectancy provider (optional)
  logger: { info: (m) => console.log(m), error: (m) => console.error(m) },
});
const SELECTED_DIAGNOSTICS_STARTED_AT = new Date().toISOString();
const dashboardLatestContextDiagnostics = {
  Dashboard_latestContext_timestamp: null,
  Dashboard_latestContext_signalId: null,
  Dashboard_latestContext_source: null,
};

function selectedDiagnosticLog(fields, level = "error") {
  const payload = {
    timestamp: new Date().toISOString(),
    signalId: null,
    setupId: null,
    endpoint: null,
    httpStatus: null,
    ...fields,
  };
  const line = `[SELECTED DIAG] ${JSON.stringify(payload)}`;
  if (level === "warn") console.warn(line);
  else console.error(line);
}

async function selectedCommunicationCounters() {
  const counters = {
    cooperativeSignal_sent: 0,
    cooperativeSignal_success: 0,
    cooperativeSignal_failed: 0,
  };
  try {
    const rows = await db.all(
      "SELECT data FROM events WHERE type=? AND ts>=? ORDER BY id ASC",
      "selected_diagnostic",
      SELECTED_DIAGNOSTICS_STARTED_AT,
    );
    for (const row of rows || []) {
      try {
        const data = typeof row.data === "string" ? JSON.parse(row.data) : row.data;
        if (Object.prototype.hasOwnProperty.call(counters, data?.diagnostic)) {
          counters[data.diagnostic] += 1;
        }
      } catch (error) {
        selectedDiagnosticLog({
          endpoint: "selected_diagnostic counter query",
          error: error.message || String(error),
          stack: error.stack || null,
        });
      }
    }
  } catch (error) {
    selectedDiagnosticLog({
      endpoint: "selected_diagnostic counter query",
      error: error.message || String(error),
      stack: error.stack || null,
    });
  }
  return counters;
}

// ── SHADOW OS v2 — Selected Advisor (ADVISOR-ONLY, flag-gated) ─────────────────
// Connects the Selected Engine to the live trade stream as a PURE ADVISORY
// layer: after a live trade open is observed, it (on detached, unref'd timers)
// recovers the signalId from the events table (read-only SELECT), builds the
// Selected Engine's DecisionContext for that exact signal, and attaches the
// opinion to an in-memory ring. It NEVER blocks/alters/delays any trade,
// NEVER writes to the database, and NEVER throws to the trading path — if the
// Selected Engine fails, the Live Bot behaves exactly as before.
// Kill switch: SELECTED_ADVISOR=off restores prior behavior exactly.
const SELECTED_ADVISOR_ENABLED = (process.env.SELECTED_ADVISOR || "on").toLowerCase() !== "off";
const selectedAdvisor = new SelectedAdvisor({
  enabled: SELECTED_ADVISOR_ENABLED,
  db,
  selectedEngine,
  logger: { info: (m) => console.log(m), error: (m) => console.error(m) },
});

// ── SHADOW OS v2 — Sprint 7.2: Telemetry Reconciler (TELEMETRY-ONLY, flag-gated) ──
// Closes the LARGEST telemetry blind spot: trades closed ON THE OANDA SIDE
// (TP fills, SL fills — including the v39.4 MFE-floor SL, whose designed
// mechanism IS an OANDA SL fill — manual closes, margin closeouts, closes while
// the bot was down) never emitted trade_close. This manager polls OANDA's
// READ-ONLY closed-trades endpoint (unref'd 60s timer) and emits a synthetic
// trade_close (synthetic:true, captureMethod:"oanda_reconciler", oandaTradeId)
// for every close the live bot missed. GET-only vs OANDA; writes ONLY events
// rows; NEVER touches the trading path. Grace delay (3 min) prevents
// double-emitting closes whose native logEvent write is still in flight;
// first-run baseline=NOW prevents backfilling historical closes as synthetic.
// Kill switch: TELEMETRY_RECONCILER=off → complete no-op (default ON — the
// blind spot is the Sprint 7.2 objective; SELECTED_ADVISOR precedent).
const TELEMETRY_RECONCILER_ENABLED = (process.env.TELEMETRY_RECONCILER || "on").toLowerCase() !== "off";
const telemetryReconciler = new TelemetryReconciler({
  db,
  logEvent,
  logger: { info: (m) => console.log(m), error: (m) => console.error(m) },
});

// ── Runtime module registry ───────────────────────────────────────────────────
// Parent-process managers use lifecycle adapters. Shadow A/B/C/D/Gate use the
// shared runtime-control file because shadowGate() runs inside the child bot
// process. Protected execution/telemetry surfaces are visible but cannot be
// toggled here: disabling them would violate the authoritative Live Bot
// contract or remove the API needed to control/observe the system.
const runtimeRegistry = new RuntimeModuleRegistry({
  logger: { info: (m) => console.log(m), error: (m) => console.error(m) },
});
for (const id of ["shadow-a", "shadow-b", "shadow-c", "shadow-d", "shadow-gate"]) {
  runtimeRegistry.register({ id, enabled: true, toggleable: true, control: true });
}
runtimeRegistry
  .register({
    id: "shadow-m",
    enabled: true,
    toggleable: true,
    lifecycle: shadowM,
  })
  .register({
    id: "shadowlab-research",
    enabled: SHADOW_LAB_RESEARCH_ENABLED,
    toggleable: true,
    lifecycle: shadowLabResearch,
  })
  .register({
    id: "knowledge-layer",
    enabled: KNOWLEDGE_LAYER_ENABLED,
    toggleable: true,
    lifecycle: knowledge,
  })
  .register({
    id: "selected-engine",
    enabled: SELECTED_ENGINE_ENABLED,
    toggleable: true,
    lifecycle: selectedEngine,
  })
  .register({
    id: "selected-advisor",
    enabled: SELECTED_ADVISOR_ENABLED,
    toggleable: true,
    lifecycle: selectedAdvisor,
  })
  .register({
    id: "telemetry-reconciler",
    enabled: TELEMETRY_RECONCILER_ENABLED,
    toggleable: true,
    lifecycle: telemetryReconciler,
  });
for (const [id, reason] of [
  ["live-engine", "Live Bot is the sole authoritative execution layer"],
  ["exit-engine", "Live Exit remains authoritative and must not be disabled here"],
  ["exit-engine-x", "Exit Engine X is protected shadow-only observability"],
  ["memory", "Memory hooks are protected best-effort hooks on the live process"],
  ["telemetry-core", "Telemetry Core is required for runtime control and observability"],
  ["health-monitor", "Health endpoints are required for safe operation"],
  ["ai-analysis", "AI Analysis is on-demand and has no background lifecycle"],
]) {
  runtimeRegistry.register({ id, enabled: true, toggleable: false, reason });
}

// ── SPRINT 9: Module Status Registry (READ-ONLY, presentation-only) ───────────
// PROJECT RULE (Sprint 9): every existing and future module must have its own
// visible status section in the dashboard — no module may stay hidden in code.
// This manager feeds the MODUŁY tab: one status card per module. It is a pure
// aggregation of feature flags, read-only DB counts and the in-memory stats
// getters of the managers above. Zero writes, zero timers, zero trading impact.
const moduleStatus = new ModuleStatusManager({
  db,
  runtimeStartedAt: PROCESS_STARTED_AT,
  flags: {
    memory:          { enabled: SHADOW_OS_MEMORY_ENABLED,     raw: process.env.SHADOW_OS_MEMORY },
    research:        { enabled: SHADOW_LAB_RESEARCH_ENABLED,  raw: process.env.SHADOW_LAB_RESEARCH },
    knowledge:       { enabled: KNOWLEDGE_LAYER_ENABLED,      raw: process.env.KNOWLEDGE_LAYER },
    selectedEngine:  { enabled: SELECTED_ENGINE_ENABLED,      raw: process.env.SELECTED_ENGINE },
    coopEntry:       { enabled: COOP_ENTRY_ENABLED,           raw: process.env.COOP_ENTRY_ENABLED },
    selectedAdvisor: { enabled: SELECTED_ADVISOR_ENABLED,     raw: process.env.SELECTED_ADVISOR },
    reconciler:      { enabled: TELEMETRY_RECONCILER_ENABLED, raw: process.env.TELEMETRY_RECONCILER },
  },
  getShadowMode,
  getShadowMStats,
  selectedAdvisor,
  selectedEngine,
  telemetryReconciler,
  memoryIntegration,
  runtimeRegistry,
  getLiveState: () => live, // `live` is defined below; only called inside request handlers
  logger: { info: (m) => console.log(m), error: (m) => console.error(m) },
});

// ── Sprint 7.1 STABILIZATION — last-resort rejection guard ────────────────────
// This process is the SUPERVISOR of the live bot (it spawns index.js). Express 4
// gives async route handlers ZERO error propagation: any rejected handler
// promise becomes an unhandledRejection, which on Node >=15 KILLS this whole
// process — and railway.json restartPolicyMaxRetries=10 means repeated crashes
// leave the bot permanently DOWN. Two such crash bugs were found and fixed in
// Sprint 7.1 (/api/insights, /api/weak-relaxed). This LOG-ONLY guard ensures no
// future endpoint bug can ever take down the trading supervisor again. It never
// alters trading behavior: it only logs and keeps the process alive.
process.on("unhandledRejection", (reason) => {
  console.error("[SERVER] UNHANDLED REJECTION (survived — log-only guard):",
    reason instanceof Error ? (reason.stack || reason.message) : String(reason));
});

const PORT = process.env.PORT || 3001;
const app  = express();

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// FOREX AI ALERT — authenticated alert ingestion and read-only history.
// ALERT_INGEST_TOKEN must be a separate, random secret of at least 32 characters.
const alertService = createAlertService({ logEvent });
const allowAlertRequest = createAlertRateLimiter({ maxRequests: 30, windowMs: 60000 });
function hasValidAlertToken(req) {
  const expected = process.env.ALERT_INGEST_TOKEN || "";
  const header = req.get("authorization") || "";
  const supplied = header.match(/^Bearer\s+(.+)$/i)?.[1] || "";
  if (expected.length < 32 || !supplied) return false;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length &&
    crypto.timingSafeEqual(expectedBytes, suppliedBytes);
}
function requireAlertToken(req, res) {
  if (!hasValidAlertToken(req)) {
    res.status(401).json({ ok: false, error: "Unauthorized" });
    return false;
  }
  const clientKey = req.ip || req.socket?.remoteAddress || "unknown";
  if (!allowAlertRequest(clientKey)) {
    res.status(429).json({ ok: false, error: "Alert API rate limit exceeded" });
    return false;
  }
  return true;
}


// ── live state (from stdout parsing) ─────────────────────────────────────────
const live = {
  botStatus:    "starting",
  dailyTrades:  0,
  openTrades:   {},   // symbol → {symbol,side,pips,peak,breakEven,entryTime}
  recentBlocks: [],   // last 20
  lastSeen:     null,
};

// ── Restore live state from DB ────────────────────────────────────────────────
// Callable at startup AND after each bot auto-restart so the dashboard never
// shows stale ghost positions from a previous bot lifecycle.
async function restoreLiveState() {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const [opens, closes, dailyRow] = await Promise.all([
      db.all("SELECT data FROM events WHERE type='trade_open'  ORDER BY id DESC LIMIT 200"),
      db.all("SELECT data FROM events WHERE type='trade_close' ORDER BY id DESC LIMIT 200"),
      db.get("SELECT COUNT(*) AS n FROM events WHERE type='trade_open' AND substr(ts,1,10)=?", today),
    ]);

    if (dailyRow?.n >= 0) {
      live.dailyTrades = dailyRow.n ?? 0;
      console.log(`[SERVER] Restored dailyTrades=${live.dailyTrades} from DB (${today})`);
    }

    const closedSids = new Set();
    for (const r of closes) {
      try { const d = JSON.parse(r.data); if (d.signalId) closedSids.add(d.signalId); } catch (_) {}
    }

    // Rebuild openTrades from scratch — clears any ghost entries from previous bot lifecycle
    live.openTrades = {};
    for (const r of opens) {
      try {
        const d = JSON.parse(r.data);
        if (!d.signalId || closedSids.has(d.signalId) || live.openTrades[d.symbol]) continue;
        live.openTrades[d.symbol] = {
          symbol:    d.symbol,
          side:      d.side    || "?",
          pips:      0,
          peak:      0,
          breakEven: false,
          entryTime: d.ts ? new Date(d.ts).getTime() : Date.now(),
        };
      } catch (_) {}
    }
    const n = Object.keys(live.openTrades).length;
    console.log(`[SERVER] Live state restored: ${n} open position(s)${n > 0 ? " — " + Object.keys(live.openTrades).join(", ") : ""}`);
  } catch (err) {
    console.error("[SERVER] Live state restore error:", err.message);
  }
}

// Run at startup — Sprint 4: memory-layer recovery runs AFTER event replay
// completes so the drift comparison sees the fully-built live object.
// OBSERVE-ONLY this sprint: recovery never mutates `live` (blueprint §1.2).
restoreLiveState()
  .then(async () => {
    if (!SHADOW_OS_MEMORY_ENABLED) return;
    const ini = await memoryIntegration.init();
    if (!ini.ok) {
      console.error(`[MEMORY-INTEGRATION] Disabled (trading unaffected): ${ini.error}`);
      return;
    }
    await memoryIntegration.recoverOnStartup({ liveState: live });
    memoryIntegration.startPeriodicPersistence(
      parseInt(process.env.SHADOW_OS_PERSIST_MS || "300000")
    );
  })
  .catch(err => console.error("[MEMORY-INTEGRATION] Startup hook error (trading unaffected):", err.message));

const sseClients = new Set();

function broadcastSSE(msg) {
  const payload = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch (_) { sseClients.delete(res); }
  }
}

// forward DB events to SSE
emitter.on("event", (row) => broadcastSSE({ source: "db", ...row }));

// L-7: SSE heartbeat — detects and removes zombie connections every 30 s
setInterval(() => {
  const payload = ": heartbeat\n\n";
  for (const res of sseClients) {
    try { res.write(payload); } catch (_) { sseClients.delete(res); }
  }
}, 30000);

// ── stdout parser (live pips / trade status) ──────────────────────────────────
let lineBuffer = "";
let exitLines  = null;

function handleBotLine(raw) {
  const line = raw.trim();
  if (!line) return;

  // EXIT block collector
  if (line.startsWith("EXIT ")) {
    exitLines = [line];
    return;
  }
  if (exitLines) {
    // "floor=" added for the PROFIT_FLOOR exit path (index.js:1210) which includes
    // a floor= field before minutes= and breakEven=.  Without it the collector
    // flushed prematurely on floor=, losing minutes/breakEven from the parse.
    if (/^(reason|profit|peak|floor|minutes|breakEven)=/.test(line)) {
      exitLines.push(line);
      if (line.startsWith("breakEven=")) {
        parseExitBlock(exitLines);
        exitLines = null;
      }
      return;
    }
    parseExitBlock(exitLines);
    exitLines = null;
  }

  // live pips: "EUR_USD -> 2.34 pips"
  const pipsM = line.match(/^(\S+) -> (-?[\d.]+) pips$/);
  if (pipsM) {
    const [, sym, p] = pipsM;
    if (live.openTrades[sym]) live.openTrades[sym].pips = parseFloat(p);
    broadcastSSE({ source: "live", type: "pips", symbol: sym, pips: parseFloat(p) });
    return;
  }

  // peak: "EUR_USD PEAK -> 3.45"
  const peakM = line.match(/^(\S+) PEAK -> (-?[\d.]+)$/);
  if (peakM) {
    const [, sym, p] = peakM;
    if (live.openTrades[sym]) live.openTrades[sym].peak = parseFloat(p);
    return;
  }

  // trade opened
  const openM = line.match(/^Trade -> (\S+) (BUY|SELL)$/);
  if (openM) {
    const [, sym, side] = openM;
    live.openTrades[sym] = { symbol: sym, side: side.toLowerCase(), pips: 0, peak: 0, breakEven: false, entryTime: Date.now() };
    broadcastSSE({ source: "live", type: "trade_opened", symbol: sym, side: side.toLowerCase() });
    console.log(`[SHADOW M DIAG] handleBotLine detected trade_open: ${sym} ${side} | server PID=${process.pid}`);
    memoryIntegration.recordTradeOpen({ symbol: sym, side }); // Sprint 4 — best-effort, never throws
    selectedAdvisor.onTradeOpen({ symbol: sym, side: side.toLowerCase() }); // ADVISOR-only — best-effort, never throws, never influences the trade
    return;
  }

  // break even
  const beM = line.match(/^(\S+) BREAK EVEN ON$/);
  if (beM && live.openTrades[beM[1]]) {
    live.openTrades[beM[1]].breakEven = true;
    return;
  }

  // daily trades counter
  const dtM = line.match(/^dailyTrades=(\d+)$/);
  if (dtM) {
    live.dailyTrades = parseInt(dtM[1]);
    broadcastSSE({ source: "live", type: "daily_count", value: live.dailyTrades });
    return;
  }

  // blocks (already in DB via logEvent, just update live panel)
  if (line.includes("BLOCK") || line.includes("MARGIN PROTECTION")) {
    live.recentBlocks.unshift({ t: new Date().toISOString(), line });
    if (live.recentBlocks.length > 20) live.recentBlocks.pop();
    broadcastSSE({ source: "live", type: "block", line });
  }
}

function parseExitBlock(lines) {
  const e = {};
  for (const l of lines) {
    if (l.startsWith("EXIT ")) { e.symbol = l.slice(5); continue; }
    const kv = l.match(/^(\w+)=(.+)$/);
    if (kv) e[kv[1]] = kv[2];
  }
  if (e.symbol) {
    delete live.openTrades[e.symbol];
    broadcastSSE({ source: "live", type: "trade_closed", symbol: e.symbol, reason: e.reason, profit: parseFloat(e.profit || 0) });
    memoryIntegration.recordTradeClose({ // Sprint 4 — best-effort, never throws
      symbol: e.symbol, reason: e.reason, profit: e.profit,
      peak: e.peak, minutes: e.minutes, breakEven: e.breakEven,
    });
  }
}

// ── bot restart state — circuit breaker + daily-limit guard ──────────────────
const MAX_DAILY_TRADES_ENV = parseInt(process.env.MAX_DAILY_TRADES || "50");
// Backoff schedule in ms: 5s → 15s → 30s → 60s cap
const _RESTART_DELAYS = [5000, 15000, 30000, 60000];
let _restartCount     = 0;
let _botStartedAt     = 0;    // timestamp when current bot process was spawned
let _botProc          = null; // Sprint 4: bot child ref so graceful shutdown can kill it first
let _serverShuttingDown = false; // Sprint 4: stops the restart loop during shutdown

function _scheduleRestart(exitCode) {
  if (_serverShuttingDown) return; // Sprint 4: never respawn the bot during shutdown
  live.botStatus = "stopped";
  broadcastSSE({ source: "live", type: "bot_status", status: "stopped" });

  // M-1: Refresh live state from DB after bot exits so dashboard clears any positions
  // that were closed via SL/TP or during the downtime window.
  restoreLiveState().catch(err => console.error("[SERVER] restoreLiveState on restart:", err.message));

  // C-1: Daily-limit guard — if today's count already meets/exceeds the limit, defer
  // restart until next UTC midnight to prevent dailyTrades counter bypass on crash+restart.
  if (live.dailyTrades >= MAX_DAILY_TRADES_ENV) {
    const now      = new Date();
    const midnight = new Date(Date.UTC(
      now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1
    ));
    const delayMs  = Math.max(midnight.getTime() - Date.now(), 0) + 5000;
    const minLeft  = Math.round(delayMs / 60000);
    console.log(
      `[SERVER] Daily limit reached (${live.dailyTrades}/${MAX_DAILY_TRADES_ENV}) — ` +
      `deferring bot restart until UTC midnight (~${minLeft} min)`
    );
    logEvent({
      type:           "bot_daily_limit_defer",
      dailyTrades:    live.dailyTrades,
      maxDailyTrades: MAX_DAILY_TRADES_ENV,
      resumeAt:       midnight.toISOString(),
    });
    setTimeout(() => { if (!_serverShuttingDown) startBot(); }, delayMs);
    return;
  }

  // L-5: Exponential backoff — reset counter if the bot ran for >5 min (healthy run)
  if (_botStartedAt && Date.now() - _botStartedAt > 5 * 60 * 1000) {
    _restartCount = 0;
  }
  const delay = _RESTART_DELAYS[Math.min(_restartCount, _RESTART_DELAYS.length - 1)];
  _restartCount++;

  if (_restartCount > _RESTART_DELAYS.length) {
    console.warn(`[SERVER] Bot crash loop detected (${_restartCount} restarts) — backing off ${delay / 1000}s`);
    logEvent({ type: "bot_restart_loop", restartCount: _restartCount, delayMs: delay });
  } else {
    console.log(`[SERVER] Bot exited (${exitCode}), restart in ${delay / 1000}s`);
  }
  memoryIntegration.recordBotRestart({ exitCode, restartCount: _restartCount, delayMs: delay }); // Sprint 4 — best-effort
  setTimeout(() => { if (!_serverShuttingDown) startBot(); }, delay);
}

// ── spawn bot ─────────────────────────────────────────────────────────────────
function startBot() {
  console.log("[SERVER] Spawning: node index.js");
  live.botStatus = "running";
  _botStartedAt  = Date.now();

  const bot = spawn("node", [path.join(__dirname, "..", "index.js")], {
    env: process.env,
    stdio: ["inherit", "pipe", "pipe"],
  });
  _botProc = bot; // Sprint 4: module-scope ref for graceful shutdown

  function onData(chunk) {
    lineBuffer += chunk.toString();
    const parts = lineBuffer.split("\n");
    lineBuffer  = parts.pop();
    for (const line of parts) {
      process.stdout.write(line + "\n");
      handleBotLine(line);
    }
  }

  bot.stdout.on("data", onData);
  bot.stderr.on("data", onData);

  bot.on("exit", (code) => _scheduleRestart(code));
}

// ── helpers ───────────────────────────────────────────────────────────────────
function parseDate(str) {
  if (!str || str === "today") return new Date().toISOString().slice(0, 10);
  return str;
}

/**
 * classifyOutcome — TELEMETRY ONLY
 * Uses stored `outcome` field when present (new events).
 * Falls back to profitPips computation for historical data without outcome field.
 *
 * Rules:
 *   pips < 0       → LOSS
 *   0 ≤ pips ≤ 1.0 → BREAKEVEN
 *   pips > 1.0     → WIN
 *
 * Only WIN and LOSS count toward win rate denominator.
 * BREAKEVEN is reported separately and excluded from W/L ratio.
 */
function classifyOutcome(d) {
  if (d.outcome && ["WIN", "LOSS", "BREAKEVEN"].includes(d.outcome)) return d.outcome;
  const p = d.profitPips || 0;
  if (p < 0)    return "LOSS";
  if (p <= 1.0) return "BREAKEVEN";
  return "WIN";
}

async function queryEvents({ type, symbol, date, limit = 500 } = {}) {
  let sql    = "SELECT id,ts,bot_id,type,symbol,data FROM events WHERE 1=1";
  const args = [];
  if (type)   { sql += " AND type=?";            args.push(type); }
  if (symbol) { sql += " AND symbol=?";          args.push(symbol); }
  if (date)   { sql += " AND substr(ts,1,10)=?"; args.push(date); }
  sql += " ORDER BY id DESC LIMIT ?";
  args.push(limit);
  return (await db.all(sql, ...args)).map(r => ({ ...r, data: JSON.parse(r.data) }));
}

// ── EXIT ENGINE X read model (read-only, bounded, cache-backed) ──────────────
// The dashboard must never materialize the complete Exit Engine X event stream.
// Counts are aggregated in the database; only a small recent sample is used for
// cards whose fields are stored inside JSON payloads. Detailed history is served
// separately through the paginated endpoint below.
const EXIT_ENGINE_X_EVENT_TYPES = Object.freeze([
  "exit_engine_x_open",
  "exit_engine_x_evaluation",
  "exit_engine_x_vote",
  "exit_engine_x_decision",
  "exit_engine_x_close",
  "exit_engine_x_lifecycle",
]);
const EXIT_ENGINE_X_SUMMARY_SAMPLE = 100;
const EXIT_ENGINE_X_SUMMARY_TTL_MS = 15000;
const exitEngineXSummaryCache = { value: null, expiresAt: 0, pending: null };

function exitXReadPayload(row) {
  if (!row) return {};
  if (row.data && typeof row.data === "object") return row.data;
  try { return typeof row.data === "string" ? JSON.parse(row.data) : row; } catch (_) { return {}; }
}

function exitXReadNumber(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function exitXReadText(...values) {
  for (const value of values) {
    if (value !== null && value !== undefined && String(value).trim() !== "") return String(value);
  }
  return null;
}

function exitXReadKey(row) {
  const p = exitXReadPayload(row);
  return String(
    p.signalId || p.tradeId || p.positionId ||
    `${p.symbol || row?.symbol || "UNKNOWN"}:${p.entryTime || p.openedAt || p.openTime || "UNKNOWN"}`
  );
}

function exitXReadAverage(values) {
  const usable = values.filter(Number.isFinite);
  return usable.length ? usable.reduce((sum, value) => sum + value, 0) / usable.length : null;
}

function exitXReadConfidence(row) {
  const p = exitXReadPayload(row);
  const candidate = p.confidence ?? p.exitConfidence ?? p.decisionConfidence;
  return candidate && typeof candidate === "object"
    ? exitXReadNumber(candidate.score, candidate.value, candidate.confidence)
    : exitXReadNumber(candidate);
}

function exitXReadKnowledgeConfidence(row) {
  const p = exitXReadPayload(row);
  const candidate = p.knowledgeConfidence ??
    p.knowledgeResult?.confidence ??
    p.knowledge?.confidence ??
    p.knowledgeScore;
  return candidate && typeof candidate === "object"
    ? exitXReadNumber(candidate.score, candidate.value, candidate.confidence)
    : exitXReadNumber(candidate);
}

function exitXReadField(row, names) {
  const p = exitXReadPayload(row);
  for (const name of names) {
    let value = p;
    for (const part of name.split(".")) value = value == null ? null : value[part];
    const number = exitXReadNumber(value);
    if (number !== null) return number;
  }
  return null;
}

function exitXReadVerdict(row) {
  const p = exitXReadPayload(row);
  const comparison = p.liveExitComparison || p.comparison || {};
  const direct = exitXReadText(
    p.finalVerdict, p.verdict, p.comparisonOutcome, p.exitXVerdict,
    comparison.finalVerdict, comparison.verdict, comparison.outcome
  );
  if (direct) return direct.toUpperCase();
  if (p.betterThanLive === true || comparison.betterThanLive === true) return "BETTER";
  if (p.worseThanLive === true || comparison.worseThanLive === true) return "WORSE";
  if (p.equalToLive === true || comparison.equalToLive === true) return "EQUAL";
  return null;
}

function exitXReadRecent(rows) {
  return rows.slice().sort((a, b) => {
    const at = Date.parse(a.ts || exitXReadPayload(a).timestamp || "") || Number(a.id) || 0;
    const bt = Date.parse(b.ts || exitXReadPayload(b).timestamp || "") || Number(b.id) || 0;
    return at - bt;
  });
}

function buildExitEngineXReadModel({ counts, recent }) {
  const opens = recent.exit_engine_x_open || [];
  const evaluations = recent.exit_engine_x_evaluation || [];
  const votes = recent.exit_engine_x_vote || [];
  const decisions = recent.exit_engine_x_decision || [];
  const closes = recent.exit_engine_x_close || [];
  const lifecycles = recent.exit_engine_x_lifecycle || [];
  const latestDecision = decisions[0] || null;
  const latestEvaluation = evaluations[0] || null;
  const latestLifecycle = lifecycles[0] || null;
  const allRecent = [...opens, ...evaluations, ...closes];
  const uniqueKeys = new Set(allRecent.map(exitXReadKey));
  const closedKeys = new Set(closes.map(exitXReadKey));
  const activeKeys = new Set(opens.map(exitXReadKey));
  for (const key of closedKeys) activeKeys.delete(key);

  const comparisonRows = closes.map(close => {
    const p = exitXReadPayload(close);
    const evaluation = evaluations.find(row => exitXReadKey(row) === exitXReadKey(close));
    const ep = exitXReadPayload(evaluation);
    const liveExit = exitXReadField(close, [
      "liveExitPips", "actualExitPips", "actualExit", "profitPips", "realizedPips",
    ]);
    const proposal = exitXReadField(close, [
      "exitXPips", "shadowExitPips", "proposedExitPips", "proposalPips", "exitX.pips",
    ]) ?? exitXReadField(evaluation, [
      "exitXPips", "shadowExitPips", "proposedExitPips", "proposalPips", "exitX.pips",
    ]);
    const difference = exitXReadField(close, [
      "exitImprovementPips", "improvementPips", "pipsSaved", "profitDifferencePips",
      "profitDifference", "differencePips",
    ]) ?? (proposal !== null && liveExit !== null ? proposal - liveExit : null);
    const verdict = exitXReadVerdict(close) || exitXReadVerdict(evaluation);
    return {
      key: exitXReadKey(close),
      symbol: exitXReadText(p.symbol, ep.symbol, close.symbol),
      entryTime: exitXReadText(p.entryTime, ep.entryTime),
      liveExit: exitXReadText(p.liveExitReason, p.exitReason, p.reason),
      liveExitPips: liveExit,
      exitXProposal: exitXReadText(p.shadowRecommendation, p.recommendation, ep.shadowRecommendation, ep.decision),
      exitXPips: proposal,
      difference,
      confidence: exitXReadConfidence(evaluation || close),
      knowledgeConfidence: exitXReadKnowledgeConfidence(evaluation || close),
      exitReason: exitXReadText(p.exitReason, p.liveExitReason, p.reason, ep.exitReason, ep.tradeStage),
      verdict,
      profitPips: exitXReadField(close, ["profitDifferencePips", "profitPips", "actualExit", "realizedPips"]),
    };
  });
  const diffs = comparisonRows.map(row => row.difference).filter(value => value !== null);
  const verdicts = comparisonRows.map(row => row.verdict).filter(Boolean);
  const better = verdicts.filter(v => ["BETTER", "WIN", "SUCCESS"].includes(v)).length;
  const worse = verdicts.filter(v => ["WORSE", "LOSS", "MISSED"].includes(v)).length;
  const equal = verdicts.filter(v => ["EQUAL", "SAME", "UNCHANGED"].includes(v)).length;
  const qualityRows = closes;
  const knowledgeRows = [...evaluations, ...closes];
  const knowledgeScores = knowledgeRows.map(exitXReadKnowledgeConfidence).filter(value => value !== null);
  const knowledgeEligible = knowledgeScores.length;
  const knowledgeMatches = knowledgeRows.filter(row => {
    const p = exitXReadPayload(row);
    return p.knowledgeResult?.matchedFingerprint === true || p.knowledgeMatched === true || p.knowledgeMatch === true;
  }).length;
  const sampleSize = Math.max(...knowledgeRows.map(row => exitXReadField(row, [
    "knowledgeResult.sampleSize", "knowledge.sampleSize", "sampleSize",
  ]) || 0), 0);
  const latestPayload = exitXReadPayload(latestEvaluation || latestDecision || latestLifecycle);
  const decisionKey = latestDecision ? exitXReadKey(latestDecision) : null;
  const decisionUpdates = decisionKey
    ? decisions.filter(row => exitXReadKey(row) === decisionKey).length
    : null;
  const decisionSequences = {};
  for (const row of decisions) {
    const key = exitXReadKey(row);
    const p = exitXReadPayload(row);
    const recommendation = exitXReadText(p.decision, p.recommendation, p.shadowRecommendation);
    if (recommendation) (decisionSequences[key] ||= []).push(recommendation);
  }
  const changes = Object.values(decisionSequences).map(sequence =>
    sequence.slice(1).reduce((n, value, index) => n + (value !== sequence[index] ? 1 : 0), 0)
  );
  const stable = Object.values(decisionSequences).filter(sequence =>
    sequence.length > 0 && new Set(sequence).size === 1
  ).length;
  const unstable = Object.values(decisionSequences).filter(sequence =>
    sequence.length > 1 && new Set(sequence).size > 1
  ).length;
  const validationSamples = comparisonRows.filter(row => row.difference !== null || row.verdict).length;
  const avgImprovement = exitXReadAverage(diffs);
  const status = validationSamples >= 300 && avgImprovement !== null && avgImprovement > 0
    ? "READY FOR LIVE"
    : validationSamples > 0 && avgImprovement !== null && avgImprovement > 0
      ? "PROMISING"
      : uniqueKeys.size > 0 ? "LEARNING" : "NOT READY";

  return {
    performance: {
      tradesObserved: Math.max(counts.exit_engine_x_open || 0, counts.exit_engine_x_evaluation || 0, counts.exit_engine_x_close || 0),
      tradesClosed: counts.exit_engine_x_close || 0,
      activeTrades: activeKeys.size,
      marketEvaluations: counts.exit_engine_x_evaluation || 0,
      decisionsMade: counts.exit_engine_x_decision || 0,
      votesCast: counts.exit_engine_x_vote || 0,
      avgEvaluationsPerTrade: uniqueKeys.size ? (counts.exit_engine_x_evaluation || 0) / uniqueKeys.size : null,
      avgDecisionsPerTrade: uniqueKeys.size ? (counts.exit_engine_x_decision || 0) / uniqueKeys.size : null,
    },
    comparison: {
      better, worse, equal,
      denominator: validationSamples || null,
      averageImprovement: avgImprovement,
      totalPipsSaved: diffs.length ? diffs.reduce((sum, value) => sum + value, 0) : null,
      largestImprovement: diffs.length ? Math.max(...diffs) : null,
      largestMissedOpportunity: diffs.length ? Math.min(...diffs) : null,
      profitDifference: exitXReadAverage(qualityRows.map(row => exitXReadField(row, ["profitDifferencePips", "profitDifference"]))),
      averageExitDelay: exitXReadAverage(qualityRows.map(row =>
        exitXReadField(row, ["exitDelayMinutes", "delayMinutes"]) ??
        (exitXReadField(row, ["exitDelayMs"]) !== null ? exitXReadField(row, ["exitDelayMs"]) / 60000 : null)
      ).filter(value => value !== null)),
    },
    quality: {
      exitEfficiency: exitXReadAverage(qualityRows.map(row => exitXReadField(row, ["exitEfficiency", "efficiency"]))),
      averageMfeAtExit: exitXReadAverage(qualityRows.map(row => exitXReadField(row, ["mfeAtExit", "mfe"]))),
      averageMaeAtExit: exitXReadAverage(qualityRows.map(row => exitXReadField(row, ["maeAtExit", "mae"]))),
      profitProtected: exitXReadAverage(qualityRows.map(row => exitXReadField(row, ["profitProtectedPips", "profitProtected"]))),
      profitGivenBack: exitXReadAverage(qualityRows.map(row => exitXReadField(row, ["profitGivenBackPips", "profitGivenBack", "regretMemory.difference", "regretScore"]))),
      earlyExitAccuracy: exitXReadAverage(qualityRows.map(row => exitXReadField(row, ["earlyExitAccuracy", "earlyExitCorrect"]))),
      lateExitAccuracy: exitXReadAverage(qualityRows.map(row => exitXReadField(row, ["lateExitAccuracy", "lateExitCorrect"]))),
      averageHoldTime: exitXReadAverage(qualityRows.map(row => exitXReadField(row, ["durationMin", "duration", "minutesOpen"]))),
      averageExitConfidence: exitXReadAverage([...evaluations, ...decisions].map(exitXReadConfidence)),
    },
    knowledge: {
      confidence: exitXReadAverage(knowledgeScores),
      matchRate: knowledgeEligible ? (knowledgeMatches / knowledgeEligible) * 100 : null,
      overrideCount: knowledgeRows.filter(row => {
        const p = exitXReadPayload(row);
        return p.knowledgeOverride === true || p.knowledgeResult?.override === true || p.overrideSource === "KNOWLEDGE";
      }).length,
      assistedDecisions: knowledgeRows.filter(row => {
        const p = exitXReadPayload(row);
        return p.knowledgeAssisted === true || p.knowledgeResult?.assisted === true || p.assistedByKnowledge === true;
      }).length,
      averageConfidence: knowledgeScores.length ? exitXReadAverage(knowledgeScores) : null,
      sampleSize: sampleSize || null,
      learningProgress: sampleSize ? Math.min(100, (sampleSize / 300) * 100) : null,
    },
    decision: {
      recommendation: exitXReadText(latestPayload.shadowRecommendation, latestPayload.decision, latestPayload.recommendation),
      reason: exitXReadText(latestPayload.reason, latestPayload.exitReason),
      confidence: exitXReadConfidence(latestEvaluation || latestDecision || latestLifecycle),
      activeState: exitXReadText(latestPayload.state, latestPayload.activeState, latestPayload.tradeStage),
      activeMode: exitXReadText(latestPayload.mode, latestPayload.exitMode, latestPayload.activeMode),
      latency: exitXReadNumber(latestPayload.decisionLatencyMs, latestPayload.latencyMs, latestPayload.latency),
      updates: decisionUpdates,
    },
    stability: {
      averageChanges: exitXReadAverage(changes),
      stable,
      unstable,
      score: stable + unstable > 0 ? (stable / (stable + unstable)) * 100 : null,
    },
    confidenceBuckets: ["90–100%", "80–90%", "70–80%", "60–70%", "Below 60%"].map((label, index) => ({
      label, accuracy: null, sample: null,
    })),
    history: comparisonRows.slice(-100).reverse(),
    logs: decisions.slice(0, 100),
    summary: {
      rating: status === "READY FOR LIVE" ? "VALIDATED" : status === "PROMISING" ? "PROMISING" : status === "LEARNING" ? "LEARNING" : "INSUFFICIENT DATA",
      expectedImprovement: avgImprovement,
      learningStage: sampleSize ? `SAMPLE ${sampleSize}` : "NO SAMPLE",
      recommendation: status === "READY FOR LIVE" ? "REVIEW PROMOTION GATE" : "CONTINUE SHADOW OBSERVATION",
      status,
      validationSamples,
    },
  };
}

async function buildExitEngineXSummary() {
  const countRows = await db.all(
    "SELECT type, COUNT(*) AS n FROM events WHERE type IN (?, ?, ?, ?, ?, ?) GROUP BY type",
    ...EXIT_ENGINE_X_EVENT_TYPES
  );
  const counts = Object.fromEntries(EXIT_ENGINE_X_EVENT_TYPES.map(type => [type, 0]));
  for (const row of countRows || []) counts[row.type] = Number(row.n) || 0;
  const recentEntries = await Promise.all(EXIT_ENGINE_X_EVENT_TYPES.map(async type => [
    type,
    await queryEvents({ type, limit: EXIT_ENGINE_X_SUMMARY_SAMPLE }),
  ]));
  const recent = Object.fromEntries(recentEntries);
  const analytics = buildExitEngineXReadModel({ counts, recent });
  const modulePayload = {
    id: "exit-engine-x",
    name: "Exit Engine X",
    status: "OBSERVING",
    connected: true,
    collectsData: true,
    influencesLive: false,
    observations: counts.exit_engine_x_evaluation,
    stats: {
      evaluations: counts.exit_engine_x_evaluation,
      votes: counts.exit_engine_x_vote,
      decisions: counts.exit_engine_x_decision,
      closedTrades: counts.exit_engine_x_close,
      mode: "SHADOW",
      advisoryOnly: true,
    },
    reason: "Shadow-only — recommendations are recorded; Live Exit remains authoritative",
  };
  return {
    ok: true,
    generated: new Date().toISOString(),
    cacheTtlMs: EXIT_ENGINE_X_SUMMARY_TTL_MS,
    sampleLimitPerType: EXIT_ENGINE_X_SUMMARY_SAMPLE,
    module: modulePayload,
    eventCounts: counts,
    recent,
    analytics,
    diagnostics: {
      source: "backend_aggregate",
      historyEndpoint: "/api/exit-engine-x/history",
      note: "Counts are database aggregates; JSON metrics use only the bounded recent sample.",
    },
  };
}

// ── API: GET /api/events ──────────────────────────────────────────────────────
app.get("/api/events", async (req, res) => {
  const rows = await queryEvents({
    type:   req.query.type,
    symbol: req.query.symbol,
    date:   req.query.date ? parseDate(req.query.date) : undefined,
    limit:  parseInt(req.query.limit || "500"),
  });
  res.json(rows);
});

// ── API: GET /api/exit-engine-x/summary ──────────────────────────────────────
// Lightweight read model for the public dashboard. The promise is shared so
// several dashboard tabs/reloads cannot stampede the database simultaneously.
app.get("/api/exit-engine-x/summary", async (req, res) => {
  try {
    const now = Date.now();
    if (exitEngineXSummaryCache.value && exitEngineXSummaryCache.expiresAt > now) {
      return res.json({ ...exitEngineXSummaryCache.value, cached: true });
    }
    if (!exitEngineXSummaryCache.pending) {
      exitEngineXSummaryCache.pending = buildExitEngineXSummary()
        .then(value => {
          exitEngineXSummaryCache.value = value;
          exitEngineXSummaryCache.expiresAt = Date.now() + EXIT_ENGINE_X_SUMMARY_TTL_MS;
          return value;
        })
        .finally(() => { exitEngineXSummaryCache.pending = null; });
    }
    const value = await exitEngineXSummaryCache.pending;
    res.json({ ...value, cached: false });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err.message || "Exit Engine X summary unavailable",
      fallback: "N/A",
    });
  }
});

// ── API: GET /api/exit-engine-x/history ──────────────────────────────────────
// Detail endpoint is deliberately separate from summary and capped at 100 rows.
// The dashboard uses this for audit/history pages instead of loading all events.
app.get("/api/exit-engine-x/history", async (req, res) => {
  try {
    const type = String(req.query.type || "exit_engine_x_decision");
    if (!EXIT_ENGINE_X_EVENT_TYPES.includes(type)) {
      return res.status(400).json({ ok: false, error: "Unsupported Exit Engine X event type" });
    }
    const rawPage = String(req.query.page ?? "1");
    if (!/^\d+$/.test(rawPage)) {
      return res.status(400).json({ ok: false, error: "page must be a positive integer" });
    }
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 50, 1), 100);
    const page = Number(rawPage);
    const maxPage = 1000;
    if (!Number.isSafeInteger(page) || page < 1 || page > maxPage) {
      return res.status(400).json({ ok: false, error: `page must be between 1 and ${maxPage}` });
    }
    const offset = (page - 1) * pageSize;
    const totalRow = await db.get("SELECT COUNT(*) AS n FROM events WHERE type=?", type);
    const rows = await db.all(
      "SELECT id,ts,bot_id,type,symbol,data FROM events WHERE type=? ORDER BY id DESC LIMIT ? OFFSET ?",
      type, pageSize, offset
    );
    const parsed = (rows || []).map(row => {
      let data = {};
      try { data = typeof row.data === "string" ? JSON.parse(row.data) : (row.data || {}); } catch (_) {}
      return { ...row, data };
    });
    const total = Number(totalRow?.n) || 0;
    res.json({
      ok: true,
      type,
      page,
      pageSize,
      total,
      hasMore: offset + parsed.length < total,
      rows: parsed,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || "Exit Engine X history unavailable", rows: [] });
  }
});

// ── API: GET /api/trades ──────────────────────────────────────────────────────
app.get("/api/trades", async (req, res) => {
  const date   = req.query.date   ? parseDate(req.query.date) : undefined;
  const symbol = req.query.symbol;

  const opens  = await queryEvents({ type: "trade_open",  symbol, date, limit: 1000 });
  const closes = await queryEvents({ type: "trade_close", symbol, date, limit: 1000 });

  const closeMap = {};
  for (const c of closes) {
    const key = c.symbol;
    if (!closeMap[key]) closeMap[key] = [];
    closeMap[key].push(c);
  }

  const trades = opens.map(o => {
    const pool  = closeMap[o.symbol] || [];
    const match = pool.find(c => c.ts >= o.ts);
    return { open: o.data, close: match?.data || null };
  });

  res.json(trades);
});

// ── API: GET /api/today ───────────────────────────────────────────────────────
app.get("/api/today", async (req, res) => {
  const date   = parseDate("today");
  const closes = await queryEvents({ type: "trade_close", date, limit: 1000 });

  let wins = 0, losses = 0, breakevens = 0, totalPeak = 0, totalDur = 0;
  for (const c of closes) {
    const d  = c.data;
    const oc = classifyOutcome(d);
    if (oc === "WIN")       wins++;
    else if (oc === "LOSS") losses++;
    else                    breakevens++;
    totalPeak += d.peak || 0;
    totalDur  += d.duration || 0;
  }

  const n        = closes.length;
  const decisive = wins + losses;
  const blocks   = (await queryEvents({ date, limit: 1000 }))
    .filter(e => ["spread_block","cooldown_block","correlation_block","pullback_block","margin_block",
                  "exhaustion_block","spread_edge_block","symbol_disabled_block"].includes(e.type));

  const blockCounts = {};
  for (const b of blocks) blockCounts[b.type] = (blockCounts[b.type] || 0) + 1;

  res.json({
    date,
    trades:      n,
    wins,
    losses,
    breakevens,
    winRate:     decisive ? ((wins / decisive) * 100).toFixed(1) : "0.0",
    avgPeak:     n ? (totalPeak / n).toFixed(2) : "0.00",
    avgDuration: n ? (totalDur  / n).toFixed(1) : "0.0",
    blockCounts,
    dailyTrades: live.dailyTrades,
  });
});

// ── API: GET /api/stats ───────────────────────────────────────────────────────
app.get("/api/stats", async (req, res) => {
  const symbol = req.query.symbol;
  const date   = req.query.date ? parseDate(req.query.date) : undefined;

  const closes = await queryEvents({ type: "trade_close", symbol, date, limit: 5000 });
  let wins = 0, losses = 0, breakevens = 0, totalPeak = 0, totalDur = 0;
  for (const c of closes) {
    const d  = c.data;
    const oc = classifyOutcome(d);
    if (oc === "WIN")       wins++;
    else if (oc === "LOSS") losses++;
    else                    breakevens++;
    totalPeak += d.peak || 0;
    totalDur  += d.duration || 0;
  }
  const n        = closes.length;
  const decisive = wins + losses;

  const [_chkBuy, _chkSell] = await Promise.all([
    queryEvents({ type: "buy_check",  symbol, date, limit: 5000 }),
    queryEvents({ type: "sell_check", symbol, date, limit: 5000 }),
  ]);
  const checks = _chkBuy.concat(_chkSell);

  const allBlocks = (await queryEvents({ date, limit: 10000 }))
    .filter(e => e.type.endsWith("_block"));

  const blockCounts = {};
  for (const b of allBlocks) blockCounts[b.type] = (blockCounts[b.type] || 0) + 1;

  res.json({
    trades:      n,
    wins,
    losses,
    breakevens,
    winRate:     decisive ? ((wins / decisive) * 100).toFixed(1) : "0.0",
    avgPeak:     n ? (totalPeak / n).toFixed(2) : "0.00",
    avgDuration: n ? (totalDur  / n).toFixed(1) : "0.0",
    checksTotal: checks.length,
    blockCounts,
    botStatus:   live.botStatus,
    dailyTrades: live.dailyTrades,
  });
});

// ── API: GET /api/symbols ─────────────────────────────────────────────────────
app.get("/api/symbols", async (req, res) => {
  const date   = req.query.date ? parseDate(req.query.date) : undefined;
  const closes = await queryEvents({ type: "trade_close", date, limit: 10000 });

  const map = {};
  for (const c of closes) {
    const sym = c.symbol;
    if (!map[sym]) map[sym] = { symbol: sym, trades: 0, wins: 0, losses: 0, breakevens: 0, totalPeak: 0, totalProfitPips: 0 };
    const d  = c.data;
    const oc = classifyOutcome(d);
    map[sym].trades++;
    if (oc === "WIN")       map[sym].wins++;
    else if (oc === "LOSS") map[sym].losses++;
    else                    map[sym].breakevens++;
    map[sym].totalPeak       += d.peak || 0;
    map[sym].totalProfitPips += d.profitPips || 0;
  }

  const result = Object.values(map).map(s => {
    const decisive = s.wins + s.losses;
    return {
      ...s,
      winRate:   decisive ? ((s.wins / decisive) * 100).toFixed(1) : "0.0",
      avgPeak:   s.trades ? (s.totalPeak / s.trades).toFixed(2) : "0.00",
      avgProfit: s.trades ? (s.totalProfitPips / s.trades).toFixed(2) : "0.00",
    };
  });

  res.json(result);
});

// ── API: GET /api/live ────────────────────────────────────────────────────────
app.get("/api/live", async (req, res) => {
  res.json({
    botStatus:    live.botStatus,
    dailyTrades:  live.dailyTrades,
    openTrades:   Object.values(live.openTrades),
    recentBlocks: live.recentBlocks,
  });
});

// ── API: GET /api/live/log — bounded history for the LIVE tab ────────────────
// The SSE stream is realtime-only. This read-only endpoint hydrates a fresh
// dashboard with the latest persisted events before it starts consuming SSE.
app.get("/api/live/log", async (req, res) => {
  try {
    const requested = Number.parseInt(req.query.limit || "100", 10);
    const limit = Number.isFinite(requested)
      ? Math.min(Math.max(requested, 1), 200)
      : 100;
    const rows = await queryEvents({ limit });
    const lines = rows.map((row) => ({
      id: row.id,
      t: row.ts,
      line: `${row.type}${row.symbol ? ` ${row.symbol}` : ""}`,
    }));
    res.json({ ok: true, lines });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── API: GET /api/export ──────────────────────────────────────────────────────
app.get("/api/export", async (req, res) => {
  const date   = parseDate(req.query.date || "today");
  const format = req.query.format || "json";
  const rows   = await queryEvents({ date, limit: 50000 });

  if (format === "csv") {
    const cols    = ["id","ts","bot_id","type","symbol"];
    const dataKeys = new Set();
    rows.forEach(r => Object.keys(r.data).forEach(k => dataKeys.add(k)));
    const dkArr  = [...dataKeys].filter(k => !["type","symbol","ts","botId","timestamp"].includes(k));
    const header = [...cols, ...dkArr].join(",");
    const lines  = rows.map(r => {
      const base = [r.id, r.ts, r.bot_id, r.type, r.symbol || ""].map(v => `"${v}"`).join(",");
      const data = dkArr.map(k => {
        const v = r.data[k];
        return v === undefined ? "" : `"${String(v).replace(/"/g,'""')}"`;
      }).join(",");
      return base + "," + data;
    });
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="forex_${date}.csv"`);
    res.send([header, ...lines].join("\n"));
    return;
  }

  res.setHeader("Content-Disposition", `attachment; filename="forex_${date}.json"`);
  res.json({ date, exported: rows.length, events: rows });
});

// ── API: GET /api/exit-manager ────────────────────────────────────────────────
// Aggregate exit quality metrics across all closed trades.
// Fields: avg_mfe_capture_pct, avg_profit_given_back, exit_efficiency,
//         avg_mfe30, avg_mfe60, avg_mfe120 (time-based MFE snapshots).
app.get("/api/exit-manager", async (req, res) => {
  const date   = req.query.date ? parseDate(req.query.date) : undefined;
  const closes = await queryEvents({ type: "trade_close", date, limit: 10000 });

  let totalMfeCap  = 0, nMfeCap  = 0;
  let totalGiven   = 0, nGiven   = 0;
  let totalEff     = 0, nEff     = 0;
  let totalMfe30   = 0, nMfe30   = 0;
  let totalMfe60   = 0, nMfe60   = 0;
  let totalMfe120  = 0, nMfe120  = 0;
  let totalRetained = 0, nRetained = 0;
  // EXIT FLOOR PROTECTION stats (v39.4)
  let floorTriggeredCount = 0;
  let totalSavedLoss = 0, nSavedLoss = 0;
  let totalProtectedProfit = 0, nProtectedProfit = 0;
  const reasonCounts = {};

  for (const c of closes) {
    const d = c.data;
    if (d.mfeCapturedPct      != null && Number.isFinite(d.mfeCapturedPct))      { totalMfeCap  += d.mfeCapturedPct;      nMfeCap++;  }
    if (d.profitGivenBackPips != null && Number.isFinite(d.profitGivenBackPips)) { totalGiven   += d.profitGivenBackPips; nGiven++;   }
    if (d.exitEfficiency      != null && Number.isFinite(d.exitEfficiency))      { totalEff     += d.exitEfficiency;      nEff++;     }
    if (d.mfe30  != null && Number.isFinite(d.mfe30))  { totalMfe30  += d.mfe30;  nMfe30++;  }
    if (d.mfe60  != null && Number.isFinite(d.mfe60))  { totalMfe60  += d.mfe60;  nMfe60++;  }
    if (d.mfe120 != null && Number.isFinite(d.mfe120)) { totalMfe120 += d.mfe120; nMfe120++; }
    // EXIT REASON DISTRIBUTION
    const reason = d.reason || "UNKNOWN";
    reasonCounts[reason] = (reasonCounts[reason] || 0) + 1;
    // RETAINED PROFIT % — pips actually kept as % of peak move
    if (d.peak != null && d.peak > 0 && d.profitPips != null) {
      totalRetained += (Math.max(0, d.profitPips) / d.peak) * 100;
      nRetained++;
    }
    // EXIT FLOOR PROTECTION (v39.4)
    if (d.exit_floor_triggered === true) {
      floorTriggeredCount++;
      if (d.saved_loss        != null && Number.isFinite(d.saved_loss))        { totalSavedLoss       += d.saved_loss;        nSavedLoss++;        }
      if (d.protected_profit  != null && Number.isFinite(d.protected_profit))  { totalProtectedProfit += d.protected_profit;  nProtectedProfit++;  }
    }
  }

  const reasonDistribution = Object.entries(reasonCounts)
    .map(([reason, count]) => ({
      reason,
      count,
      pct: closes.length > 0 ? parseFloat(((count / closes.length) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.count - a.count);

  res.json({
    totalTrades:            closes.length,
    avg_mfe_capture_pct:    nMfeCap   ? parseFloat((totalMfeCap   / nMfeCap).toFixed(1))   : null,
    avg_profit_given_back:  nGiven    ? parseFloat((totalGiven    / nGiven).toFixed(2))    : null,
    exit_efficiency:        nEff      ? parseFloat((totalEff      / nEff).toFixed(1))      : null,
    avg_retained_profit:    nRetained ? parseFloat((totalRetained / nRetained).toFixed(1)) : null,
    avg_mfe30:              nMfe30    ? parseFloat((totalMfe30    / nMfe30).toFixed(2))    : null,
    avg_mfe60:              nMfe60    ? parseFloat((totalMfe60    / nMfe60).toFixed(2))    : null,
    avg_mfe120:             nMfe120   ? parseFloat((totalMfe120   / nMfe120).toFixed(2))   : null,
    sampleMfe30:            nMfe30,
    sampleMfe60:            nMfe60,
    sampleMfe120:           nMfe120,
    reasonDistribution,
    // EXIT FLOOR PROTECTION stats (v39.4)
    floor_triggered_count:  floorTriggeredCount,
    avg_saved_pips:         nSavedLoss       ? parseFloat((totalSavedLoss       / nSavedLoss).toFixed(2))       : null,
    avg_protected_profit:   nProtectedProfit ? parseFloat((totalProtectedProfit / nProtectedProfit).toFixed(2)) : null,
  });
});

// ── API: GET /api/spread-edge-analysis ───────────────────────────────────────
// Classifies spread_edge_block events into LOW / MEDIUM / HIGH tiers by edgeRatio.
// Joins with blocked_outcome events (15-min window) for move stats per tier.
// HIGH  0.90–1.15 — near-miss, almost profitable edge
// MEDIUM 0.60–0.90 — moderate shortfall
// LOW   < 0.60    — very poor edge, wide spread relative to expected move
app.get("/api/spread-edge-analysis", async (req, res) => {
  const date     = req.query.date ? parseDate(req.query.date) : undefined;
  const blocks   = await queryEvents({ type: "spread_edge_block", date, limit: 20000 });
  const outcomes = (await queryEvents({ type: "blocked_outcome",   date, limit: 20000 }))
    .filter(o => o.data.blockType === "spread_edge_block");

  const outcomeBySignal = {};
  for (const o of outcomes) {
    const sid = o.data.signalId;
    if (sid) outcomeBySignal[sid] = o.data;
  }

  function classify(er) {
    if (er >= 0.90) return "HIGH";
    if (er >= 0.60) return "MEDIUM";
    return "LOW";
  }

  const tiers = {
    HIGH:   { total: 0, withOutcome: 0, movedCount: 0, totalMove: 0, dirCorrect: 0, description: "edgeRatio 0.90–1.15 — near-miss" },
    MEDIUM: { total: 0, withOutcome: 0, movedCount: 0, totalMove: 0, dirCorrect: 0, description: "edgeRatio 0.60–0.90 — moderate gap" },
    LOW:    { total: 0, withOutcome: 0, movedCount: 0, totalMove: 0, dirCorrect: 0, description: "edgeRatio < 0.60 — wide spread" },
  };

  for (const b of blocks) {
    const cls = classify(b.data.edgeRatio || 0);
    const t   = tiers[cls];
    t.total++;
    const oc = b.data.signalId ? outcomeBySignal[b.data.signalId] : null;
    if (oc) {
      t.withOutcome++;
      t.totalMove += oc.absoluteMovePips || 0;
      if (oc.wouldHaveOutcome === "MOVED") t.movedCount++;
      if (oc.directionCorrect === true)    t.dirCorrect++;
    }
  }

  const classes = Object.entries(tiers).map(([cls, t]) => ({
    class:         cls,
    description:   t.description,
    total:         t.total,
    withOutcome:   t.withOutcome,
    movedPct:      t.withOutcome > 0 ? parseFloat(((t.movedCount / t.withOutcome) * 100).toFixed(1)) : null,
    dirCorrectPct: t.withOutcome > 0 ? parseFloat(((t.dirCorrect / t.withOutcome) * 100).toFixed(1)) : null,
    avgMove:       t.withOutcome > 0 ? parseFloat((t.totalMove   / t.withOutcome).toFixed(2))        : null,
  }));

  res.json({ classes, totalBlocked: blocks.length, totalWithOutcomes: outcomes.length });
});

// ── API: GET /api/cooldown-analysis ───────────────────────────────────────────
// Analyzes cooldown_block events: blocked count, direction breakdown, move stats.
// Direction from lastDirection field (set v39.3+, proxied from lastTradeDirection[symbol]).
// Subsequent price movement from blocked_outcome events (15-min window).
app.get("/api/cooldown-analysis", async (req, res) => {
  const date     = req.query.date ? parseDate(req.query.date) : undefined;
  const blocks   = await queryEvents({ type: "cooldown_block",  date, limit: 20000 });
  const outcomes = (await queryEvents({ type: "blocked_outcome", date, limit: 20000 }))
    .filter(o => o.data.blockType === "cooldown_block");

  const outcomeBySignal = {};
  for (const o of outcomes) {
    const sid = o.data.signalId;
    if (sid) outcomeBySignal[sid] = o.data;
  }

  const symbolMap  = {};
  const sessionMap = {};
  let buyBlocked = 0, sellBlocked = 0, noDir = 0;
  let buyCorrect = 0, sellCorrect = 0;
  let totalMove = 0, nMove = 0, movedCount = 0;

  for (const b of blocks) {
    const dir = b.data.lastDirection || null;
    const sym = b.symbol || b.data.symbol;
    const ses = b.data.session || "UNKNOWN";

    if (dir === "buy")       buyBlocked++;
    else if (dir === "sell") sellBlocked++;
    else                     noDir++;

    if (!symbolMap[sym])  symbolMap[sym]  = { symbol: sym,  total: 0, withOutcome: 0, _move: 0 };
    if (!sessionMap[ses]) sessionMap[ses] = { session: ses, total: 0, withOutcome: 0 };
    symbolMap[sym].total++;
    sessionMap[ses].total++;

    const oc = b.data.signalId ? outcomeBySignal[b.data.signalId] : null;
    if (oc) {
      totalMove += oc.absoluteMovePips || 0;
      nMove++;
      symbolMap[sym].withOutcome++;
      symbolMap[sym]._move += oc.absoluteMovePips || 0;
      sessionMap[ses].withOutcome++;
      if (oc.wouldHaveOutcome === "MOVED") movedCount++;
      if (oc.directionCorrect === true) {
        if (dir === "buy")       buyCorrect++;
        else if (dir === "sell") sellCorrect++;
      }
    }
  }

  const bySymbol = Object.values(symbolMap).map(s => ({
    symbol:      s.symbol,
    total:       s.total,
    withOutcome: s.withOutcome,
    avgMove:     s.withOutcome > 0 ? parseFloat((s._move / s.withOutcome).toFixed(2)) : null,
  })).sort((a, b) => b.total - a.total);

  const bySession = Object.values(sessionMap).sort((a, b) => b.total - a.total);

  res.json({
    totalBlocked:      blocks.length,
    totalWithOutcomes: outcomes.length,
    movedPct:          nMove > 0 ? parseFloat(((movedCount  / nMove) * 100).toFixed(1)) : null,
    avgMove:           nMove > 0 ? parseFloat((totalMove    / nMove).toFixed(2))        : null,
    buy:  { blocked: buyBlocked,  dirCorrectPct: buyBlocked  > 0 ? parseFloat(((buyCorrect  / buyBlocked)  * 100).toFixed(1)) : null },
    sell: { blocked: sellBlocked, dirCorrectPct: sellBlocked > 0 ? parseFloat(((sellCorrect / sellBlocked) * 100).toFixed(1)) : null },
    noDirectionCount: noDir,
    bySymbol,
    bySession,
  });
});

// ── SSE: GET /api/events/stream ───────────────────────────────────────────────
app.get("/api/events/stream", async (req, res) => {
  res.writeHead(200, {
    "Content-Type":  "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection":    "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });

  sseClients.add(res);

  res.write(`data: ${JSON.stringify({ source: "live", type: "init", live: {
    botStatus:    live.botStatus,
    dailyTrades:  live.dailyTrades,
    openTrades:   Object.values(live.openTrades),
    recentBlocks: live.recentBlocks,
  } })}\n\n`);

  const ka = setInterval(() => { try { res.write(": ka\n\n"); } catch (_) {} }, 25000);
  req.on("close", () => { clearInterval(ka); sseClients.delete(res); });
});

// ── API: GET /api/winrate-analysis ───────────────────────────────────────────
app.get("/api/winrate-analysis", async (req, res) => {
  const date = req.query.date ? parseDate(req.query.date) : undefined;

  const opens  = await queryEvents({ type: "trade_open",    date, limit: 5000  });
  const closes = await queryEvents({ type: "trade_close",   date, limit: 5000  });
  const regime = await queryEvents({ type: "market_regime", date, limit: 50000 });

  const regBySymbol = {};
  for (const r of regime) {
    (regBySymbol[r.symbol] = regBySymbol[r.symbol] || []).push(r);
  }

  const matched = [];
  for (const o of opens) {
    const sym    = o.symbol;
    const openTs = o.ts;
    const close  = closes.find(c => c.symbol === sym && c.ts >= openTs);
    if (!close) continue;

    const won    = classifyOutcome(close.data) === "WIN";
    const pool   = regBySymbol[sym] || [];
    let best = null, bestDiff = Infinity;
    for (const r of pool) {
      const diff = Math.abs(new Date(r.ts) - new Date(openTs));
      if (diff < bestDiff) { bestDiff = diff; best = r; }
    }
    matched.push({
      symbol:      sym,
      won,
      profitPips:  close.data.profitPips || 0,
      atr:         best?.data?.atr          ?? null,
      spread:      best?.data?.spread       ?? null,
      emaDistance: best?.data?.emaDistance  ?? null,
      hour:        best?.data?.hour         ?? new Date(openTs).getUTCHours(),
      dow:         best?.data?.dow          ?? new Date(openTs).getUTCDay(),
      // NEW: session and bucket fields from enriched trade_open data
      session:     close.data.session       ?? o.data.session  ?? null,
      volBucket:   close.data.volatilityBucket ?? o.data.volatilityBucket ?? null,
      trendBkt:    close.data.trendBucket      ?? o.data.trendBucket      ?? null,
    });
  }

  function bucketWinRate(items, getKey) {
    const map = {};
    for (const t of items) {
      const k = getKey(t);
      if (k === null || k === undefined) continue;
      if (!map[k]) map[k] = { wins: 0, total: 0 };
      map[k].total++;
      if (t.won) map[k].wins++;
    }
    return Object.entries(map)
      .map(([key, v]) => ({
        key,
        winRate: v.total > 0 ? parseFloat(((v.wins / v.total) * 100).toFixed(1)) : 0,
        trades:  v.total,
        wins:    v.wins,
      }))
      .sort((a, b) => String(a.key).localeCompare(String(b.key), undefined, { numeric: true }));
  }

  const atrBuckets = bucketWinRate(matched, t => {
    if (t.atr === null) return null;
    const a = parseFloat(t.atr);
    if (a < 5)  return "0-5 p";
    if (a < 10) return "5-10 p";
    if (a < 15) return "10-15 p";
    if (a < 20) return "15-20 p";
    return "20+ p";
  });

  const hourBuckets = bucketWinRate(matched, t =>
    t.hour !== null && t.hour !== undefined ? String(t.hour).padStart(2, "0") + ":00" : null
  );

  const spreadBuckets = bucketWinRate(matched, t => {
    if (t.spread === null) return null;
    const s = parseFloat(t.spread);
    if (s < 0.5) return "0-0.5";
    if (s < 1.0) return "0.5-1.0";
    if (s < 1.5) return "1.0-1.5";
    return "1.5+";
  });

  const symbolBuckets  = bucketWinRate(matched, t => t.symbol);
  const sessionBuckets = bucketWinRate(matched, t => t.session);
  const volBuckets     = bucketWinRate(matched, t => t.volBucket);
  const trendBuckets   = bucketWinRate(matched, t => t.trendBkt);

  res.json({
    atrBuckets, hourBuckets, spreadBuckets, symbolBuckets,
    sessionBuckets, volBuckets, trendBuckets,
    totalTrades: matched.length,
  });
});

// ── API: GET /api/fingerprints ────────────────────────────────────────────────
app.get("/api/fingerprints", async (req, res) => {
  const date = req.query.date ? parseDate(req.query.date) : undefined;
  const minN = parseInt(req.query.min || "1");

  const opens  = await queryEvents({ type: "trade_open",  date, limit: 5000 });
  const closes = await queryEvents({ type: "trade_close", date, limit: 5000 });

  const matched = [];
  for (const o of opens) {
    const fp = o.data.fingerprint;
    if (!fp) continue;
    const close = closes.find(c => c.symbol === o.symbol && c.ts >= o.ts);
    if (!close) continue;

    matched.push({
      fingerprint: fp,
      fpDetail:    o.data.fp || null,
      symbol:      o.symbol,
      side:        o.data.side,
      won:         classifyOutcome(close.data) === "WIN",
      profitPips:  close.data.profitPips || 0,
      mfe:         close.data.mfe              || 0,
      mae:         Math.abs(close.data.mae     || 0),
    });
  }

  const groups = {};
  for (const t of matched) {
    const k = t.fingerprint;
    if (!groups[k]) groups[k] = { fingerprint: k, fpDetail: t.fpDetail, wins: 0, total: 0, totalPips: 0, totalMfe: 0, totalMae: 0 };
    groups[k].total++;
    groups[k].totalPips += t.profitPips;
    groups[k].totalMfe  += t.mfe;
    groups[k].totalMae  += t.mae;
    if (t.won) groups[k].wins++;
  }

  const list = Object.values(groups)
    .filter(g => g.total >= minN)
    .map(g => ({
      fingerprint: g.fingerprint,
      fpDetail:    g.fpDetail,
      wins:        g.wins,
      losses:      g.total - g.wins,
      total:       g.total,
      winRate:     parseFloat(((g.wins / g.total) * 100).toFixed(1)),
      avgPips:     parseFloat((g.totalPips / g.total).toFixed(2)),
      avgMfe:      parseFloat((g.totalMfe  / g.total).toFixed(2)),
      avgMae:      parseFloat((g.totalMae  / g.total).toFixed(2)),
    }));

  const byWinRate  = (a, b) => b.winRate - a.winRate || b.total - a.total;
  const top20      = [...list].sort(byWinRate).slice(0, 20);
  const bottom20   = [...list].sort((a, b) => -byWinRate(a, b)).slice(0, 20);

  res.json({ top20, bottom20, totalTrades: matched.length, uniquePatterns: list.length });
});

// ── API: GET /api/excursion ───────────────────────────────────────────────────
app.get("/api/excursion", async (req, res) => {
  const date = req.query.date ? parseDate(req.query.date) : undefined;

  const closes = await queryEvents({ type: "trade_close", date, limit: 5000 });
  const real   = closes.map(c => ({ ...c, oc: classifyOutcome(c.data) }));
  const wins   = real.filter(r => r.oc === "WIN");
  const losses = real.filter(r => r.oc === "LOSS");

  function agg(arr, key) {
    const vals = arr.map(r => r.data[key]).filter(v => v != null && Number.isFinite(v));
    if (!vals.length) return { avg: null, min: null, max: null, n: 0 };
    const sum = vals.reduce((a, b) => a + b, 0);
    return {
      avg: parseFloat((sum / vals.length).toFixed(2)),
      min: parseFloat(Math.min(...vals).toFixed(2)),
      max: parseFloat(Math.max(...vals).toFixed(2)),
      n:   vals.length,
    };
  }

  const allMFE  = agg(real,   "mfe");
  const allMAE  = agg(real,   "mae");
  const winMFE  = agg(wins,   "mfe");
  const lossMFE = agg(losses, "mfe");
  const winMAE  = agg(wins,   "mae");
  const lossMAE = agg(losses, "mae");

  const mfeMAERatio = (allMFE.avg != null && allMAE.avg != null && allMAE.avg !== 0)
    ? parseFloat((allMFE.avg / Math.abs(allMAE.avg)).toFixed(2))
    : null;

  function hist(arr, key, size = 2) {
    const map = {};
    for (const r of arr) {
      const v = r.data[key];
      if (v == null || !Number.isFinite(v)) continue;
      const b = Math.round(v / size) * size;
      map[b] = (map[b] || 0) + 1;
    }
    return Object.entries(map)
      .map(([k, count]) => ({ bucket: parseFloat(k), count }))
      .sort((a, b) => a.bucket - b.bucket);
  }

  const mfeHist = hist(real, "mfe");
  const maeHist = hist(real, "mae");

  const comparison = [
    { label: "MFE avg",  win: winMFE.avg,  loss: lossMFE.avg  },
    { label: "MFE max",  win: winMFE.max,  loss: lossMFE.max  },
    { label: "MAE avg",  win: winMAE.avg,  loss: lossMAE.avg  },
    { label: "MAE min",  win: winMAE.min,  loss: lossMAE.min  },
  ];

  // EXIT EFFICIENCY analytics — TELEMETRY ONLY
  const exitEff  = agg(real, "exitEfficiency");
  const entryEff = agg(real, "entryEfficiencyPips");

  res.json({
    totalTrades: real.length,
    wins:        wins.length,
    losses:      losses.length,
    mfeMAERatio,
    allMFE, allMAE,
    winMFE, lossMFE,
    winMAE, lossMAE,
    mfeHist, maeHist,
    comparison,
    exitEfficiency:  exitEff,
    entryEfficiency: entryEff,
    timing: {
      timeToProfit: agg(real, "timeToProfit"),
      timeToDd:     agg(real, "timeToDd"),
      breakEven:    agg(real, "beTime"),
    },
  });
});

// ── API: GET /api/confirmation-lag ───────────────────────────────────────────
// Counts how often each entry condition is TRUE vs FALSE across all buy/sell checks.
// Lowest trueRate = most restrictive condition = likely the lag source.
app.get("/api/confirmation-lag", async (req, res) => {
  const date = req.query.date ? parseDate(req.query.date) : undefined;

  const [_chkBuy, _chkSell] = await Promise.all([
    queryEvents({ type: "buy_check",  date, limit: 5000 }),
    queryEvents({ type: "sell_check", date, limit: 5000 }),
  ]);
  const checks = _chkBuy.concat(_chkSell);

  const conditions = ["trend","candle","ema","strength","m1trend","m1candle","m1prev","m1close"];
  const counts = {};
  for (const k of conditions) counts[k] = { trueN: 0, falseN: 0, total: 0 };

  for (const c of checks) {
    const d = c.data;
    for (const k of conditions) {
      if (d[k] !== undefined) {
        counts[k].total++;
        if (d[k]) counts[k].trueN++;
        else       counts[k].falseN++;
      }
    }
  }

  const result = conditions
    .map(k => ({
      condition: k,
      total:     counts[k].total,
      trueN:     counts[k].trueN,
      falseN:    counts[k].falseN,
      trueRate:  counts[k].total ? parseFloat((counts[k].trueN / counts[k].total * 100).toFixed(1)) : null,
    }))
    .sort((a, b) => (a.trueRate ?? 100) - (b.trueRate ?? 100));

  res.json({
    totalChecks:      checks.length,
    conditions:       result,
    mostRestrictive:  result[0]                  || null,
    leastRestrictive: result[result.length - 1]  || null,
    postEntryFailures: (await queryEvents({ type: "post_entry_failure", date, limit: 500 })).length,
  });
});

// ── API: GET /api/regime ──────────────────────────────────────────────────────
app.get("/api/regime", async (req, res) => {
  const rows = await queryEvents({
    type:   "market_regime",
    symbol: req.query.symbol,
    date:   req.query.date ? parseDate(req.query.date) : undefined,
    limit:  parseInt(req.query.limit || "1000"),
  });
  res.json(rows);
});

// ── API: GET /api/session-performance ────────────────────────────────────────
// Aggregates trade_close events by market session (ASIA/LONDON/OVERLAP/NEW_YORK/DEAD_ZONE).
// Returns win rate, avg profit, avg MFE per session for regime-based analysis.
app.get("/api/session-performance", async (req, res) => {
  const date   = req.query.date ? parseDate(req.query.date) : undefined;
  const closes = await queryEvents({ type: "trade_close", date, limit: 10000 });

  const map = {};
  for (const c of closes) {
    const session = c.data.session || "UNKNOWN";
    if (!map[session]) map[session] = { session, trades: 0, wins: 0, losses: 0, totalPips: 0, totalMFE: 0, totalExit: 0, exitN: 0 };
    const d  = c.data;
    const oc = classifyOutcome(d);
    map[session].trades++;
    if (oc === "WIN")       map[session].wins++;
    else if (oc === "LOSS") map[session].losses++;
    map[session].totalPips += d.profitPips || 0;
    map[session].totalMFE  += d.mfe        || 0;
    if (d.exitEfficiency != null) {
      map[session].totalExit += d.exitEfficiency;
      map[session].exitN++;
    }
  }

  const result = Object.values(map).map(s => {
    const decisive = s.wins + s.losses;
    return {
      session:      s.session,
      trades:       s.trades,
      wins:         s.wins,
      losses:       s.losses,
      winRate:      decisive ? parseFloat(((s.wins / decisive) * 100).toFixed(1)) : 0,
      avgPips:      s.trades ? parseFloat((s.totalPips / s.trades).toFixed(2)) : 0,
      avgMFE:       s.trades ? parseFloat((s.totalMFE  / s.trades).toFixed(2)) : 0,
      avgExitEff:   s.exitN  ? parseFloat((s.totalExit / s.exitN).toFixed(1))  : null,
    };
  }).sort((a, b) => b.winRate - a.winRate);

  res.json(result);
});

// ── API: GET /api/blocked-outcomes ───────────────────────────────────────────
// Returns blocked_outcome events for filter effectiveness analysis.
// Shows whether filtered signals would have been profitable 15 min later.
app.get("/api/blocked-outcomes", async (req, res) => {
  const date  = req.query.date ? parseDate(req.query.date) : undefined;
  const rows  = await queryEvents({ type: "blocked_outcome", date, limit: 2000 });

  const byType = {};
  for (const r of rows) {
    const bt = r.data.blockType || "unknown";
    if (!byType[bt]) byType[bt] = { blockType: bt, total: 0, moved: 0, stagnant: 0, totalMovePips: 0 };
    byType[bt].total++;
    byType[bt].totalMovePips += r.data.absoluteMovePips || 0;
    if (r.data.wouldHaveOutcome === "MOVED") byType[bt].moved++;
    else                                      byType[bt].stagnant++;
  }

  const summary = Object.values(byType).map(b => ({
    blockType:     b.blockType,
    total:         b.total,
    moved:         b.moved,
    stagnant:      b.stagnant,
    movedPct:      b.total ? parseFloat(((b.moved / b.total) * 100).toFixed(1)) : 0,
    avgMovePips:   b.total ? parseFloat((b.totalMovePips / b.total).toFixed(2)) : 0,
  })).sort((a, b) => b.movedPct - a.movedPct);

  res.json({ summary, recent: rows.slice(0, 50).map(r => r.data), total: rows.length });
});

// ── API: GET /api/drift ───────────────────────────────────────────────────────
// Returns recent strategy_drift_alert events for monitoring.
app.get("/api/drift", async (req, res) => {
  const date = req.query.date ? parseDate(req.query.date) : undefined;
  const rows = await queryEvents({ type: "strategy_drift_alert", date, limit: 100 });
  res.json({ alerts: rows.map(r => ({ ts: r.ts, ...r.data })), total: rows.length });
});

// ── API: GET /api/insights ────────────────────────────────────────────────────
// Aggregated decision intelligence — best/worst session, symbol, fingerprint,
// exit efficiency, filter cost analysis, regime performance.
// Powers the INSIGHTS tab in the dashboard.
app.get("/api/insights", async (req, res) => {
  const date   = req.query.date ? parseDate(req.query.date) : undefined;
  const closes = await queryEvents({ type: "trade_close",  date, limit: 10000 });
  const opens  = await queryEvents({ type: "trade_open",   date, limit: 10000 });
  // BUGFIX (Sprint 7.1): queryEvents() is async — calling .filter() directly on
  // the returned Promise threw a synchronous TypeError on EVERY request. With
  // Express 4 (no async-error handling) + Node >=15 the rejected handler promise
  // became an unhandledRejection that CRASHED this whole process — and this
  // process is the parent that spawns the live bot. Every INSIGHTS tab visit /
  // report generation therefore 502'd here, reset all in-memory state (advisor
  // ring, Selected ring) and restarted the bot. Await first, then filter.
  const blocks = (await queryEvents({ date, limit: 20000 }))
    .filter(e => e.type.endsWith("_block") && !e.type.startsWith("signal_"));

  // ── Session performance ───────────────────────────────────────────────────
  const sessionMap = {};
  for (const c of closes) {
    const s = c.data.session || "UNKNOWN";
    if (!sessionMap[s]) sessionMap[s] = { wins: 0, losses: 0, totalPips: 0, totalMFE: 0, totalExitEff: 0, exitN: 0 };
    const oc = classifyOutcome(c.data);
    if (oc === "WIN")       sessionMap[s].wins++;
    else if (oc === "LOSS") sessionMap[s].losses++;
    sessionMap[s].totalPips    += c.data.profitPips || 0;
    sessionMap[s].totalMFE     += c.data.mfe        || 0;
    if (c.data.exitEfficiency != null) {
      sessionMap[s].totalExitEff += c.data.exitEfficiency;
      sessionMap[s].exitN++;
    }
  }
  const sessionStats = Object.entries(sessionMap).map(([session, s]) => {
    const decisive = s.wins + s.losses;
    return {
      session,
      winRate:    decisive ? parseFloat(((s.wins / decisive) * 100).toFixed(1)) : 0,
      avgPips:    (s.wins + s.losses) ? parseFloat((s.totalPips / (s.wins + s.losses)).toFixed(2)) : 0,
      avgMFE:     (s.wins + s.losses) ? parseFloat((s.totalMFE  / (s.wins + s.losses)).toFixed(2)) : 0,
      avgExitEff: s.exitN ? parseFloat((s.totalExitEff / s.exitN).toFixed(1)) : null,
      trades:     s.wins + s.losses,
    };
  });
  const bestSession  = sessionStats.sort((a, b) => b.winRate - a.winRate)[0] || null;
  const worstSession = [...sessionStats].sort((a, b) => a.winRate - b.winRate)[0] || null;

  // ── Symbol performance ────────────────────────────────────────────────────
  const symMap = {};
  for (const c of closes) {
    const sym = c.symbol;
    if (!symMap[sym]) symMap[sym] = { wins: 0, losses: 0, totalPips: 0 };
    const oc = classifyOutcome(c.data);
    if (oc === "WIN")       symMap[sym].wins++;
    else if (oc === "LOSS") symMap[sym].losses++;
    symMap[sym].totalPips += c.data.profitPips || 0;
  }
  const symStats = Object.entries(symMap).map(([symbol, s]) => {
    const decisive = s.wins + s.losses;
    return { symbol, winRate: decisive ? parseFloat(((s.wins / decisive) * 100).toFixed(1)) : 0, trades: decisive, avgPips: decisive ? parseFloat((s.totalPips / decisive).toFixed(2)) : 0 };
  });
  const worstSymbol = symStats.sort((a, b) => a.winRate - b.winRate)[0] || null;
  const bestSymbol  = [...symStats].sort((a, b) => b.winRate - a.winRate)[0] || null;

  // ── Most expensive filter (most blocks) ──────────────────────────────────
  const blockCounts = {};
  for (const b of blocks) {
    blockCounts[b.type] = (blockCounts[b.type] || 0) + 1;
  }
  const blockArr         = Object.entries(blockCounts).map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count);
  const mostExpensiveFilter = blockArr[0] || null;
  const totalBlocks         = blockArr.reduce((s, b) => s + b.count, 0);

  // ── Exit efficiency ───────────────────────────────────────────────────────
  const effVals = closes
    .map(c => c.data.exitEfficiency)
    .filter(v => v != null && Number.isFinite(v));
  const avgExitEfficiency = effVals.length
    ? parseFloat((effVals.reduce((a, b) => a + b, 0) / effVals.length).toFixed(1))
    : null;
  const lowestExitEff = effVals.length ? parseFloat(Math.min(...effVals).toFixed(1)) : null;

  // ── Entry efficiency ──────────────────────────────────────────────────────
  const entryVals = closes
    .map(c => c.data.entryEfficiencyPips)
    .filter(v => v != null && Number.isFinite(v));
  const avgEntryEfficiency = entryVals.length
    ? parseFloat((entryVals.reduce((a, b) => a + b, 0) / entryVals.length).toFixed(2))
    : null;

  // ── Fingerprint ───────────────────────────────────────────────────────────
  const fpGroups = {};
  for (const o of opens) {
    const fp = o.data.fingerprint;
    if (!fp) continue;
    const close = closes.find(c => c.symbol === o.symbol && c.ts >= o.ts);
    if (!close) continue;
    if (!fpGroups[fp]) fpGroups[fp] = { wins: 0, total: 0, totalPips: 0 };
    fpGroups[fp].total++;
    fpGroups[fp].totalPips += close.data.profitPips || 0;
    if (classifyOutcome(close.data) === "WIN") fpGroups[fp].wins++;
  }
  const fpList = Object.entries(fpGroups)
    .map(([fp, g]) => ({ fp, winRate: parseFloat(((g.wins / g.total) * 100).toFixed(1)), avgPips: parseFloat((g.totalPips / g.total).toFixed(2)), total: g.total }))
    .filter(g => g.total >= 2);
  const bestFingerprint  = fpList.sort((a, b) => b.winRate - a.winRate)[0] || null;
  const worstFingerprint = [...fpList].sort((a, b) => a.winRate - b.winRate)[0] || null;

  // ── Volatility regime performance ─────────────────────────────────────────
  const volMap = {};
  for (const c of closes) {
    const vb = c.data.volatilityBucket || "UNKNOWN";
    if (!volMap[vb]) volMap[vb] = { wins: 0, losses: 0, totalPips: 0, totalMFE: 0 };
    const oc = classifyOutcome(c.data);
    if (oc === "WIN")       volMap[vb].wins++;
    else if (oc === "LOSS") volMap[vb].losses++;
    volMap[vb].totalPips += c.data.profitPips || 0;
    volMap[vb].totalMFE  += c.data.mfe        || 0;
  }
  const volStats = Object.entries(volMap).map(([bucket, v]) => {
    const decisive = v.wins + v.losses;
    return { bucket, winRate: decisive ? parseFloat(((v.wins / decisive) * 100).toFixed(1)) : 0, avgMFE: decisive ? parseFloat((v.totalMFE / decisive).toFixed(2)) : 0, trades: decisive };
  });
  const highestMFERegime = volStats.sort((a, b) => b.avgMFE - a.avgMFE)[0] || null;
  const bestVolRegime    = [...volStats].sort((a, b) => b.winRate - a.winRate)[0] || null;

  // ── Post-entry failures ───────────────────────────────────────────────────
  const postEntryFailures = (await queryEvents({ type: "post_entry_failure", date, limit: 500 })).length;

  // ── Drift alerts ──────────────────────────────────────────────────────────
  const driftAlerts = await queryEvents({ type: "strategy_drift_alert", date, limit: 10 });

  res.json({
    summary: {
      totalTrades:        closes.length,
      totalBlocks,
      avgExitEfficiency,
      avgEntryEfficiency,
      postEntryFailures,
      driftAlertCount:   driftAlerts.length,
    },
    bestSession,
    worstSession,
    bestSymbol,
    worstSymbol,
    mostExpensiveFilter,
    blockBreakdown: blockArr,
    bestFingerprint,
    worstFingerprint,
    highestMFERegime,
    bestVolRegime,
    sessionStats,
    volStats,
    recentDriftAlerts: driftAlerts.slice(0, 3).map(r => ({ ts: r.ts, ...r.data })),
  });
});

// ── API: GET /api/m1trend-experiment ──────────────────────────────────────────
// Project Snowball — M1Trend hard-block removal experiment.
// Segments all closed trades by m1TrendAtEntry boolean from trade_open events.
// Group A: m1trend=true (baseline)   Group B: m1trend=false (experiment)
// Compare win rate, avg pips, avg MFE, avg MAE, exit efficiency for both groups.
app.get("/api/m1trend-experiment", async (req, res) => {
  const date   = req.query.date ? parseDate(req.query.date) : undefined;
  const opens  = await queryEvents({ type: "trade_open",  date, limit: 10000 });
  const closes = await queryEvents({ type: "trade_close", date, limit: 10000 });

  // Index opens by signalId for fast lookup
  const openMap = {};
  for (const o of opens) {
    if (o.data.signalId) openMap[o.data.signalId] = o.data;
  }

  const makeGroup = () => ({ wins: 0, losses: 0, be: 0, totalPips: 0, totalMFE: 0, totalMAE: 0, exitEffArr: [], n: 0 });
  const groups = { m1true: makeGroup(), m1false: makeGroup(), unknown: makeGroup() };

  for (const c of closes) {
    const od = openMap[c.data.signalId];
    let grp;
    if (!od || od.m1TrendAtEntry === undefined) grp = groups.unknown;
    else grp = od.m1TrendAtEntry ? groups.m1true : groups.m1false;

    const oc = classifyOutcome(c.data);
    if (oc === "WIN")       grp.wins++;
    else if (oc === "LOSS") grp.losses++;
    else                    grp.be++;
    grp.n++;
    grp.totalPips += c.data.profitPips || 0;
    grp.totalMFE  += c.data.mfe        || 0;
    grp.totalMAE  += c.data.mae        || 0;
    if (c.data.exitEfficiency != null) grp.exitEffArr.push(c.data.exitEfficiency);
  }

  function summarize(g, label) {
    const decisive = g.wins + g.losses;
    return {
      label,
      trades:    g.n,
      wins:      g.wins,
      losses:    g.losses,
      breakevens: g.be,
      winRate:   decisive ? ((g.wins / decisive) * 100).toFixed(1) : "0.0",
      avgPips:   g.n ? (g.totalPips / g.n).toFixed(2) : "0.00",
      avgMFE:    g.n ? (g.totalMFE  / g.n).toFixed(2) : "0.00",
      avgMAE:    g.n ? (g.totalMAE  / g.n).toFixed(2) : "0.00",
      avgExitEff: g.exitEffArr.length
        ? (g.exitEffArr.reduce((a, b) => a + b, 0) / g.exitEffArr.length).toFixed(1)
        : null,
    };
  }

  res.json({
    groupA:    summarize(groups.m1true,  "m1trend=TRUE  (baseline)"),
    groupB:    summarize(groups.m1false, "m1trend=FALSE (experiment)"),
    preExperiment: summarize(groups.unknown, "pre-experiment (no m1TrendAtEntry tag)"),
    experimentNote: "M1Trend_HardBlock_Removed — Project Snowball decision quality experiment. Rollback: git revert to b250cf5.",
  });
});

// ── API: GET /api/almost-trades ───────────────────────────────────────────────
// Returns per-condition stats aggregated from almost_trade_outcome events.
// "Almost trades" = setups passing >= 4 of 9 gate conditions that were NOT executed.
app.get("/api/almost-trades", async (req, res) => {
  const date     = req.query.date ? parseDate(req.query.date) : undefined;
  const outcomes = await queryEvents({ type: "almost_trade_outcome", date, limit: 10000 });
  const signals  = await queryEvents({ type: "almost_trade",         date, limit: 10000 });

  const condMap = {};
  for (const o of outcomes) {
    const d = o.data;
    for (const fc of (d.failedConditions || [])) {
      if (!condMap[fc]) condMap[fc] = { condition: fc, total: 0, reached2p: 0, reached4p: 0, reached6p: 0, totalMovePips: 0, correctDir: 0 };
      condMap[fc].total++;
      if (d.reached2p)        condMap[fc].reached2p++;
      if (d.reached4p)        condMap[fc].reached4p++;
      if (d.reached6p)        condMap[fc].reached6p++;
      if (d.directionCorrect) condMap[fc].correctDir++;
      condMap[fc].totalMovePips += Math.abs(d.maxMovePips || 0);
    }
  }

  const conditionStats = Object.values(condMap).map(c => ({
    condition:     c.condition,
    total:         c.total,
    reached2p:     c.reached2p,
    reached4p:     c.reached4p,
    reached6p:     c.reached6p,
    pct2p:         c.total ? ((c.reached2p / c.total) * 100).toFixed(1) : "0.0",
    pct4p:         c.total ? ((c.reached4p / c.total) * 100).toFixed(1) : "0.0",
    pct6p:         c.total ? ((c.reached6p / c.total) * 100).toFixed(1) : "0.0",
    avgMove:       c.total ? (c.totalMovePips / c.total).toFixed(1) : "0.0",
    dirCorrectPct: c.total ? ((c.correctDir / c.total) * 100).toFixed(1) : "0.0",
  })).sort((a, b) => parseFloat(b.pct4p) - parseFloat(a.pct4p));

  // Module 3: Missed Opportunities by pass score (passCount breakdown)
  const passcoreMap = {};
  for (const o of outcomes) {
    const pc = o.data.passCount;
    if (!pc) continue;
    const key = `${pc}/9`;
    if (!passcoreMap[key]) passcoreMap[key] = { score: key, passCount: pc, blocked: 0, reached2p: 0, reached4p: 0, reached6p: 0, totalMove: 0 };
    passcoreMap[key].blocked++;
    if (o.data.reached2p) passcoreMap[key].reached2p++;
    if (o.data.reached4p) passcoreMap[key].reached4p++;
    if (o.data.reached6p) passcoreMap[key].reached6p++;
    passcoreMap[key].totalMove += Math.abs(o.data.maxMovePips || 0);
  }
  const passcoreStats = Object.values(passcoreMap).sort((a, b) => b.passCount - a.passCount).map(p => ({
    score:   p.score,
    blocked: p.blocked,
    pct2p:   p.blocked ? ((p.reached2p / p.blocked) * 100).toFixed(1) : "0.0",
    pct4p:   p.blocked ? ((p.reached4p / p.blocked) * 100).toFixed(1) : "0.0",
    pct6p:   p.blocked ? ((p.reached6p / p.blocked) * 100).toFixed(1) : "0.0",
    avgMove: p.blocked ? (p.totalMove / p.blocked).toFixed(1) : "0.0",
  }));

  res.json({
    totalSignals:   signals.length,
    totalOutcomes:  outcomes.length,
    conditionStats,
    passcoreStats,
    recentSignals:  signals.slice(0, 20).map(r => ({ ts: r.ts, symbol: r.symbol, ...r.data })),
    recentOutcomes: outcomes.slice(0, 20).map(r => ({ ts: r.ts, symbol: r.symbol, ...r.data })),
  });
});

// ── API: GET /api/blocked-winners-v2 ─────────────────────────────────────────
// Blocked Winners Analysis V2 — per-condition BUY / SELL split.
// For each failing gate condition: shows whether it blocks BUY setups,
// SELL setups, or both, and how far price moved afterward.
app.get("/api/blocked-winners-v2", async (req, res) => {
  const date     = req.query.date ? parseDate(req.query.date) : undefined;
  const outcomes = await queryEvents({ type: "almost_trade_outcome", date, limit: 10000 });

  const condAll  = {};
  const condBuy  = {};
  const condSell = {};

  function addTo(map, fc, d) {
    if (!map[fc]) map[fc] = { condition: fc, total: 0, reached2p: 0, reached4p: 0, reached6p: 0, totalMove: 0, correctDir: 0 };
    map[fc].total++;
    if (d.reached2p)        map[fc].reached2p++;
    if (d.reached4p)        map[fc].reached4p++;
    if (d.reached6p)        map[fc].reached6p++;
    if (d.directionCorrect) map[fc].correctDir++;
    map[fc].totalMove += Math.abs(d.maxMovePips || 0);
  }

  function toStats(map) {
    return Object.values(map).map(c => ({
      condition:     c.condition,
      total:         c.total,
      pct2p:         c.total ? parseFloat(((c.reached2p / c.total) * 100).toFixed(1)) : 0,
      pct4p:         c.total ? parseFloat(((c.reached4p / c.total) * 100).toFixed(1)) : 0,
      pct6p:         c.total ? parseFloat(((c.reached6p / c.total) * 100).toFixed(1)) : 0,
      avgMove:       c.total ? parseFloat((c.totalMove   / c.total).toFixed(2)) : 0,
      dirCorrectPct: c.total ? parseFloat(((c.correctDir / c.total) * 100).toFixed(1)) : 0,
    })).sort((a, b) => b.pct4p - a.pct4p);
  }

  for (const o of outcomes) {
    const d   = o.data;
    const dir = (d.direction || "").toLowerCase();
    for (const fc of (d.failedConditions || [])) {
      addTo(condAll, fc, d);
      if (dir === "buy")  addTo(condBuy,  fc, d);
      if (dir === "sell") addTo(condSell, fc, d);
    }
  }

  res.json({
    total:         toStats(condAll),
    buy:           toStats(condBuy),
    sell:          toStats(condSell),
    totalOutcomes: outcomes.length,
  });
});

// ── API: GET /api/condition-performance ───────────────────────────────────────
// Per-condition pass / fail stats linked to trade outcomes via signalId.
// For each of the 9 gate conditions: pass count, fail count, win rate,
// avg pips, avg MFE, avg MAE — computed only for evaluations that led to a trade.
app.get("/api/condition-performance", async (req, res) => {
  const date   = req.query.date ? parseDate(req.query.date) : undefined;
  const checks = [
    ...await queryEvents({ type: "buy_check",  date, limit: 10000 }),
    ...await queryEvents({ type: "sell_check", date, limit: 10000 }),
  ];
  const opens  = await queryEvents({ type: "trade_open",  date, limit: 10000 });
  const closes = await queryEvents({ type: "trade_close", date, limit: 10000 });

  const closeBySignal = {};
  for (const c of closes) {
    if (c.data.signalId) closeBySignal[c.data.signalId] = c.data;
  }

  const CONDS = ["trend", "m5close", "candle", "ema", "strength", "m1trend", "m1candle", "m1prev", "m1close"];

  // BLOCKED WINNERS % — join buy/sell_check.signalId → almost_trade_outcome.signalId
  // When condition k=false AND signal produced an almost_trade_outcome with reached4p → blocked winner
  const atOutcomes = await queryEvents({ type: "almost_trade_outcome", date, limit: 10000 });
  const atBySignal = {};
  for (const o of atOutcomes) {
    const sid = o.data.signalId;
    if (sid) atBySignal[sid] = o.data;
  }

  const stats = {};
  for (const k of CONDS) {
    stats[k] = { condition: k, passCount: 0, failCount: 0, traded: 0, wins: 0, losses: 0,
                 totalPips: 0, totalMfe: 0, totalMae: 0, failWithOutcome: 0, failReached4p: 0 };
  }

  for (const c of checks) {
    const d     = c.data;
    const close = d.signalId ? closeBySignal[d.signalId] : null;
    const ato   = d.signalId ? atBySignal[d.signalId]    : null;
    for (const k of CONDS) {
      const s = stats[k];
      if (d[k] === true) {
        s.passCount++;
        if (close) {
          s.traded++;
          const oc = classifyOutcome(close);
          if (oc === "WIN")       s.wins++;
          else if (oc === "LOSS") s.losses++;
          s.totalPips += close.profitPips || 0;
          s.totalMfe  += close.mfe        || 0;
          s.totalMae  += Math.abs(close.mae || 0);
        }
      } else if (d[k] === false) {
        s.failCount++;
        if (ato) {
          s.failWithOutcome++;
          if (ato.reached4p) s.failReached4p++;
        }
      }
    }
  }

  const conditions = Object.values(stats).map(s => {
    const decisive = s.wins + s.losses;
    return {
      condition:         s.condition,
      passCount:         s.passCount,
      failCount:         s.failCount,
      traded:            s.traded,
      winRate:           decisive ? parseFloat(((s.wins / decisive) * 100).toFixed(1)) : null,
      avgPips:           s.traded ? parseFloat((s.totalPips / s.traded).toFixed(2)) : null,
      avgMfe:            s.traded ? parseFloat((s.totalMfe  / s.traded).toFixed(2)) : null,
      avgMae:            s.traded ? parseFloat((s.totalMae  / s.traded).toFixed(2)) : null,
      blockedWinnersPct: s.failWithOutcome > 0
        ? parseFloat(((s.failReached4p / s.failWithOutcome) * 100).toFixed(1)) : null,
    };
  });

  res.json({ conditions, totalChecks: checks.length, totalTrades: opens.length });
});

// ── API: GET /api/m5trend-experiment ──────────────────────────────────────────
// Project Snowball — M5Trend hard-block removal experiment.
// Segments all closed trades by m5TrendAtEntry boolean from trade_open events.
// Group A: m5trend=true (baseline)   Group B: m5trend=false (experiment)
app.get("/api/m5trend-experiment", async (req, res) => {
  const date   = req.query.date ? parseDate(req.query.date) : undefined;
  const opens  = await queryEvents({ type: "trade_open",  date, limit: 10000 });
  const closes = await queryEvents({ type: "trade_close", date, limit: 10000 });

  const openMap = {};
  for (const o of opens) {
    if (o.data.signalId) openMap[o.data.signalId] = o.data;
  }

  const makeGroup = () => ({ wins: 0, losses: 0, be: 0, totalPips: 0, totalMFE: 0, totalMAE: 0, exitEffArr: [], n: 0 });
  const groups = { m5true: makeGroup(), m5false: makeGroup(), unknown: makeGroup() };

  for (const c of closes) {
    const od = openMap[c.data.signalId];
    let grp;
    if (!od || od.m5TrendAtEntry === undefined) grp = groups.unknown;
    else grp = od.m5TrendAtEntry ? groups.m5true : groups.m5false;

    const oc = classifyOutcome(c.data);
    if (oc === "WIN")       grp.wins++;
    else if (oc === "LOSS") grp.losses++;
    else                    grp.be++;
    grp.n++;
    grp.totalPips += c.data.profitPips || 0;
    grp.totalMFE  += c.data.mfe        || 0;
    grp.totalMAE  += c.data.mae        || 0;
    if (c.data.exitEfficiency != null) grp.exitEffArr.push(c.data.exitEfficiency);
  }

  function summarize(g, label) {
    const decisive = g.wins + g.losses;
    return {
      label,
      trades:     g.n,
      wins:       g.wins,
      losses:     g.losses,
      breakevens: g.be,
      winRate:    decisive ? ((g.wins / decisive) * 100).toFixed(1) : "0.0",
      avgPips:    g.n ? (g.totalPips / g.n).toFixed(2) : "0.00",
      avgMFE:     g.n ? (g.totalMFE  / g.n).toFixed(2) : "0.00",
      avgMAE:     g.n ? (g.totalMAE  / g.n).toFixed(2) : "0.00",
      avgExitEff: g.exitEffArr.length
        ? (g.exitEffArr.reduce((a, b) => a + b, 0) / g.exitEffArr.length).toFixed(1)
        : null,
    };
  }

  res.json({
    groupA:    summarize(groups.m5true,  "m5trend=TRUE  (baseline)"),
    groupB:    summarize(groups.m5false, "m5trend=FALSE (experiment)"),
    preExperiment: summarize(groups.unknown, "pre-experiment (no m5TrendAtEntry tag)"),
    experimentNote: "M5Trend_HardBlock_Removed — Project Snowball. Rollback: git revert to 472ea02.",
  });
});

// ── API: GET /api/m1close-experiment ──────────────────────────────────────────
// Project Snowball — M1Close hard-block removal experiment.
// Segments all closed trades by m1CloseAtEntry boolean from trade_open events.
// Group A: m1close=true (baseline)   Group B: m1close=false (experiment)
app.get("/api/m1close-experiment", async (req, res) => {
  const date   = req.query.date ? parseDate(req.query.date) : undefined;
  const opens  = await queryEvents({ type: "trade_open",  date, limit: 10000 });
  const closes = await queryEvents({ type: "trade_close", date, limit: 10000 });

  const openMap = {};
  for (const o of opens) {
    if (o.data.signalId) openMap[o.data.signalId] = o.data;
  }

  const makeGroup = () => ({ wins: 0, losses: 0, be: 0, totalPips: 0, totalMFE: 0, totalMAE: 0, exitEffArr: [], n: 0 });
  const groups = { m1true: makeGroup(), m1false: makeGroup(), unknown: makeGroup() };

  for (const c of closes) {
    const od = openMap[c.data.signalId];
    let grp;
    if (!od || od.m1CloseAtEntry === undefined) grp = groups.unknown;
    else grp = od.m1CloseAtEntry ? groups.m1true : groups.m1false;

    const oc = classifyOutcome(c.data);
    if (oc === "WIN")       grp.wins++;
    else if (oc === "LOSS") grp.losses++;
    else                    grp.be++;
    grp.n++;
    grp.totalPips += c.data.profitPips || 0;
    grp.totalMFE  += c.data.mfe        || 0;
    grp.totalMAE  += c.data.mae        || 0;
    if (c.data.exitEfficiency != null) grp.exitEffArr.push(c.data.exitEfficiency);
  }

  function summarize(g, label) {
    const decisive = g.wins + g.losses;
    return {
      label,
      trades:     g.n,
      wins:       g.wins,
      losses:     g.losses,
      breakevens: g.be,
      winRate:    decisive ? ((g.wins / decisive) * 100).toFixed(1) : "0.0",
      avgPips:    g.n ? (g.totalPips / g.n).toFixed(2) : "0.00",
      avgMFE:     g.n ? (g.totalMFE  / g.n).toFixed(2) : "0.00",
      avgMAE:     g.n ? (g.totalMAE  / g.n).toFixed(2) : "0.00",
      avgExitEff: g.exitEffArr.length
        ? (g.exitEffArr.reduce((a, b) => a + b, 0) / g.exitEffArr.length).toFixed(1)
        : null,
    };
  }

  res.json({
    groupA:    summarize(groups.m1true,  "m1close=TRUE  (baseline)"),
    groupB:    summarize(groups.m1false, "m1close=FALSE (experiment)"),
    preExperiment: summarize(groups.unknown, "pre-experiment (no m1CloseAtEntry tag)"),
    experimentNote: "M1Close_HardBlock_Removed — Project Snowball Gate v3. Rollback: git revert to 261260e.",
  });
});

// ── API: GET /api/gate-experiment ─────────────────────────────────────────────
// Project Snowball — Gate v3 relaxed path tracking.
// Segments trades by entryGate: "HARD" (6 conditions) vs "RELAXED" (passScore>=6 + anchor).
app.get("/api/gate-experiment", async (req, res) => {
  const date   = req.query.date ? parseDate(req.query.date) : undefined;
  const opens  = await queryEvents({ type: "trade_open",  date, limit: 10000 });
  const closes = await queryEvents({ type: "trade_close", date, limit: 10000 });

  const openMap = {};
  for (const o of opens) {
    if (o.data.signalId) openMap[o.data.signalId] = o.data;
  }

  const makeGroup = () => ({ wins: 0, losses: 0, be: 0, totalPips: 0, totalMFE: 0, totalMAE: 0, exitEffArr: [], n: 0 });
  const groups = { hard: makeGroup(), relaxed: makeGroup(), unknown: makeGroup() };

  for (const c of closes) {
    const od = openMap[c.data.signalId];
    let grp;
    if (!od || !od.entryGate) grp = groups.unknown;
    else grp = od.entryGate === "HARD" ? groups.hard : groups.relaxed;

    const oc = classifyOutcome(c.data);
    if (oc === "WIN")       grp.wins++;
    else if (oc === "LOSS") grp.losses++;
    else                    grp.be++;
    grp.n++;
    grp.totalPips += c.data.profitPips || 0;
    grp.totalMFE  += c.data.mfe        || 0;
    grp.totalMAE  += c.data.mae        || 0;
    if (c.data.exitEfficiency != null) grp.exitEffArr.push(c.data.exitEfficiency);
  }

  function summarize(g, label) {
    const decisive = g.wins + g.losses;
    return {
      label,
      trades:     g.n,
      wins:       g.wins,
      losses:     g.losses,
      breakevens: g.be,
      winRate:    decisive ? ((g.wins / decisive) * 100).toFixed(1) : "0.0",
      avgPips:    g.n ? (g.totalPips / g.n).toFixed(2) : "0.00",
      avgMFE:     g.n ? (g.totalMFE  / g.n).toFixed(2) : "0.00",
      avgMAE:     g.n ? (g.totalMAE  / g.n).toFixed(2) : "0.00",
      avgExitEff: g.exitEffArr.length
        ? (g.exitEffArr.reduce((a, b) => a + b, 0) / g.exitEffArr.length).toFixed(1)
        : null,
    };
  }

  res.json({
    groupA: summarize(groups.hard,    "HARD gate  (6 conditions)"),
    groupB: summarize(groups.relaxed, "RELAXED gate (passScore≥6 + anchor)"),
    preExperiment: summarize(groups.unknown, "pre-Gate-v3 (no entryGate tag)"),
    experimentNote: "Gate_v3 — Project Snowball. RELAXED = passScore>=6 AND ema+strength+candle TRUE.",
  });
});

// ── API: GET /api/post-entry-failures ─────────────────────────────────────────
// Module 1: Per-condition failure analysis — which conditions were FALSE on losing post-entry trades.
// Module 4: Failure pattern clustering   — unique condition patterns on LOSS trades, sorted by count.
// Module 5: Session failure analysis     — post-entry failures grouped by trading session.
app.get("/api/post-entry-failures", async (req, res) => {
  const date   = req.query.date ? parseDate(req.query.date) : undefined;
  const pefs   = await queryEvents({ type: "post_entry_failure", date, limit: 5000 });
  const opens  = await queryEvents({ type: "trade_open",         date, limit: 10000 });
  const closes = await queryEvents({ type: "trade_close",        date, limit: 10000 });

  const openMap  = {};
  const closeMap = {};
  for (const o of opens)  if (o.data.signalId) openMap[o.data.signalId]  = o.data;
  for (const c of closes) if (c.data.signalId) closeMap[c.data.signalId] = c.data;

  // Module 1 — per-condition stats (only for post-entry failures with conditionMap)
  const COND_KEYS = ["trend","m5close","candle","ema","strength","m1trend","m1candle","m1prev","m1close"];
  const condStats = {};
  let totalMFE = 0, totalMAE = 0, totalPips = 0, enrichedCount = 0;

  for (const pef of pefs) {
    const od = openMap[pef.data.signalId];
    const cl = od ? closeMap[pef.data.signalId] : null;
    if (od?.conditionMap) {
      enrichedCount++;
      totalMAE  += pef.data.mae || 0;
      totalMFE  += cl?.mfe        || 0;
      totalPips += cl?.profitPips || 0;
      for (const k of COND_KEYS) {
        if (!od.conditionMap[k]) {   // condition was FALSE at entry
          if (!condStats[k]) condStats[k] = { condition: k, fails: 0, totalMAE: 0, totalMFE: 0, totalPips: 0 };
          condStats[k].fails++;
          condStats[k].totalMAE  += pef.data.mae || 0;
          condStats[k].totalMFE  += cl?.mfe        || 0;
          condStats[k].totalPips += cl?.profitPips || 0;
        }
      }
    }
  }

  // Module 4 — failure pattern clustering on all LOSS trade_closes that have conditionMap
  const patternMap = {};
  for (const c of closes) {
    if (classifyOutcome(c.data) !== "LOSS") continue;
    const od = openMap[c.data.signalId];
    if (!od?.conditionMap) continue;
    const pat = COND_KEYS.map(k => od.conditionMap[k] ? "T" : "F").join("");
    if (!patternMap[pat]) patternMap[pat] = { pattern: pat, count: 0, totalPips: 0, totalMFE: 0, totalMAE: 0 };
    patternMap[pat].count++;
    patternMap[pat].totalPips += c.data.profitPips || 0;
    patternMap[pat].totalMFE  += c.data.mfe        || 0;
    patternMap[pat].totalMAE  += c.data.mae        || 0;
  }

  // Module 5 — session failure stats
  const sessionStats = {};
  for (const pef of pefs) {
    const sess = pef.data.session || "UNKNOWN";
    const cl   = closeMap[pef.data.signalId];
    if (!sessionStats[sess]) sessionStats[sess] = { session: sess, fails: 0, totalMAE: 0, totalMFE: 0, totalPips: 0 };
    sessionStats[sess].fails++;
    sessionStats[sess].totalMAE  += pef.data.mae || 0;
    sessionStats[sess].totalMFE  += cl?.mfe        || 0;
    sessionStats[sess].totalPips += cl?.profitPips || 0;
  }

  res.json({
    total:        pefs.length,
    enriched:     enrichedCount,
    avgMAE:       enrichedCount ? (totalMAE  / enrichedCount).toFixed(2) : "0.00",
    avgMFE:       enrichedCount ? (totalMFE  / enrichedCount).toFixed(2) : "0.00",
    avgPips:      enrichedCount ? (totalPips / enrichedCount).toFixed(2) : "0.00",
    conditions: Object.values(condStats).map(c => ({
      condition: c.condition,
      fails:     c.fails,
      avgMAE:    c.fails ? (c.totalMAE  / c.fails).toFixed(2) : "0.00",
      avgMFE:    c.fails ? (c.totalMFE  / c.fails).toFixed(2) : "0.00",
      avgPips:   c.fails ? (c.totalPips / c.fails).toFixed(2) : "0.00",
    })).sort((a, b) => b.fails - a.fails),
    patterns: Object.values(patternMap)
      .sort((a, b) => b.count - a.count)
      .slice(0, 15)
      .map(p => ({
        pattern: p.pattern,
        count:   p.count,
        avgPips: (p.totalPips / p.count).toFixed(2),
        avgMFE:  (p.totalMFE  / p.count).toFixed(2),
        avgMAE:  (p.totalMAE  / p.count).toFixed(2),
      })),
    sessions: Object.values(sessionStats).map(s => ({
      session: s.session,
      fails:   s.fails,
      avgMAE:  s.fails ? (s.totalMAE  / s.fails).toFixed(2) : "0.00",
      avgMFE:  s.fails ? (s.totalMFE  / s.fails).toFixed(2) : "0.00",
      avgPips: s.fails ? (s.totalPips / s.fails).toFixed(2) : "0.00",
    })).sort((a, b) => b.fails - a.fails),
  });
});

// ── API: GET /api/trade-quality ────────────────────────────────────────────────
// Module 2: Trade Quality Score — segments closed trades by passCount (# of 9 conditions met at entry).
// Compares win rate, avg pips, avg MFE, avg MAE across 9/9 vs 8/9 vs 7/9 etc.
app.get("/api/trade-quality", async (req, res) => {
  const date   = req.query.date ? parseDate(req.query.date) : undefined;
  const opens  = await queryEvents({ type: "trade_open",  date, limit: 10000 });
  const closes = await queryEvents({ type: "trade_close", date, limit: 10000 });

  const openMap = {};
  for (const o of opens) {
    if (o.data.signalId && o.data.passCount !== undefined) openMap[o.data.signalId] = o.data;
  }

  const scores = {};
  for (const c of closes) {
    const od = openMap[c.data.signalId];
    if (!od) continue;
    const pc  = od.passCount;
    const key = `${pc}/9`;
    if (!scores[key]) scores[key] = { score: key, passCount: pc, wins: 0, losses: 0, be: 0, totalPips: 0, totalMFE: 0, totalMAE: 0, n: 0 };
    const s  = scores[key];
    const oc = classifyOutcome(c.data);
    if (oc === "WIN")       s.wins++;
    else if (oc === "LOSS") s.losses++;
    else                    s.be++;
    s.n++;
    s.totalPips += c.data.profitPips || 0;
    s.totalMFE  += c.data.mfe        || 0;
    s.totalMAE  += c.data.mae        || 0;
  }

  res.json(Object.values(scores).sort((a, b) => b.passCount - a.passCount).map(s => {
    const decisive = s.wins + s.losses;
    return {
      score:      s.score,
      trades:     s.n,
      wins:       s.wins,
      losses:     s.losses,
      breakevens: s.be,
      winRate:    decisive ? ((s.wins / decisive) * 100).toFixed(1) : "0.0",
      avgPips:    s.n ? (s.totalPips / s.n).toFixed(2) : "0.00",
      avgMFE:     s.n ? (s.totalMFE  / s.n).toFixed(2) : "0.00",
      avgMAE:     s.n ? (s.totalMAE  / s.n).toFixed(2) : "0.00",
    };
  }));
});

// ── API: GET /api/pipeline-audit ─────────────────────────────────────────────
// Full decision pipeline waterfall: counts at every stage + recent rejections.
// Answers: WHY Checks=0, WHERE signals disappear, WHAT the terminal blocker is.
app.get("/api/pipeline-audit", async (req, res) => {
  const date  = req.query.date ? parseDate(req.query.date) : undefined;
  const lim   = 50000;

  // ── Stage counts — all queries parallelised; .length extracted from resolved arrays ──
  // Bug fix: `await queryEvents(...).length` evaluates as `await (promise.length)` = `await undefined`
  // because property access binds tighter than `await`. All counts now via Promise.all.
  const [
    _detectedR, _cooldownR, _openTradeR, _correlationR, _disabledR,
    _spreadR, candleRows, _exhaustionR, _spreadEdgeR, _pullbackR,
    _marginR, _defenseR, _buyCheckR, _sellCheckR, _gateBlockR,
    _almostR, _tradeOpenR, closes,
  ] = await Promise.all([
    queryEvents({ type: "signal_detected",      date, limit: lim }),
    queryEvents({ type: "cooldown_block",        date, limit: lim }),
    queryEvents({ type: "open_trade_block",      date, limit: lim }),
    queryEvents({ type: "correlation_block",     date, limit: lim }),
    queryEvents({ type: "symbol_disabled_block", date, limit: lim }),
    queryEvents({ type: "spread_block",          date, limit: lim }),
    queryEvents({ type: "candle_block",          date, limit: lim }),
    queryEvents({ type: "exhaustion_block",      date, limit: lim }),
    queryEvents({ type: "spread_edge_block",     date, limit: lim }),
    queryEvents({ type: "pullback_block",        date, limit: lim }),
    queryEvents({ type: "margin_block",          date, limit: lim }),
    queryEvents({ type: "defense_mode_skip",     date, limit: lim }),
    queryEvents({ type: "buy_check",             date, limit: lim }),
    queryEvents({ type: "sell_check",            date, limit: lim }),
    queryEvents({ type: "entry_blocked_at_gate", date, limit: lim }),
    queryEvents({ type: "almost_trade",          date, limit: lim }),
    queryEvents({ type: "trade_open",            date, limit: lim }),
    queryEvents({ type: "trade_close",           date, limit: lim }),
  ]);

  const detected    = _detectedR.length;
  const cooldown    = _cooldownR.length;
  const openTrade   = _openTradeR.length;
  const correlation = _correlationR.length;
  const disabled    = _disabledR.length;
  const spread      = _spreadR.length;
  const candleM5    = candleRows.filter(e => e.data.reason === "m5_insufficient").length;
  const candleM1    = candleRows.filter(e => e.data.reason === "m1_insufficient").length;
  const exhaustion  = _exhaustionR.length;
  const spreadEdge  = _spreadEdgeR.length;
  const pullback    = _pullbackR.length;
  const margin      = _marginR.length;
  const defense     = _defenseR.length;
  const buyChecks   = _buyCheckR.length;
  const sellChecks  = _sellCheckR.length;
  const checksTotal = buyChecks;  // one per eval (same as sellChecks)
  const gateBlocks  = _gateBlockR.length;
  const almostN     = _almostR.length;
  const tradeOpens  = _tradeOpenR.length;
  const tradeCloses = closes.length;

  // Outcome taxonomy
  let wins = 0, losses = 0, breakevens = 0;
  for (const c of closes) {
    const oc = classifyOutcome(c.data);
    if (oc === "WIN")       wins++;
    else if (oc === "LOSS") losses++;
    else                    breakevens++;
  }

  // ── Waterfall — pipeline stage survival ─────────────────────────────────
  // Blocks are sequential + mutually exclusive: each signal exits on first block.
  // Survivors = detected − cumulative blocks up to that stage.
  let rem = detected;
  const waterfall = [];
  const stage = (name, blocks, note) => {
    rem -= (blocks || 0);
    waterfall.push({ stage: name, blocks: blocks || 0, survivors: rem, note: note || "" });
  };
  waterfall.push({ stage: "Signals Detected",       blocks: null, survivors: detected, note: "signal_detected events" });
  stage("After Cooldown Block",          cooldown,    "cooldown_block events");
  stage("After Open-Trade Block",        openTrade,   "open_trade_block events [NEW]");
  stage("After Correlation Block",       correlation, "correlation_block events");
  stage("After Disabled-Symbol Block",   disabled,    "symbol_disabled_block events");
  stage("After Spread Block (>2.0p)",    spread,      "spread_block events");
  stage("After M5 Candle Block",         candleM5,    "candle_block[m5_insufficient] events [NEW]");
  stage("After Exhaustion Block",        exhaustion,  "exhaustion_block events");
  stage("After SpreadEdge Block",        spreadEdge,  "spread_edge_block events");
  stage("After M1 Candle Block",         candleM1,    "candle_block[m1_insufficient] events [NEW]");
  stage("After Pullback Block (>1.5p)",  pullback,    "pullback_block events");
  stage("After Margin Block (>50%)",     margin,      "margin_block events");
  stage("After Defense-Mode Skip",       defense,     "defense_mode_skip events");

  // Expected vs actual at gate
  const expectedAtGate = rem;   // based on block arithmetic
  const actualAtGate   = checksTotal;
  const silentLeakage  = expectedAtGate - actualAtGate;

  waterfall.push({
    stage:     "Reached Gate (Checks)",
    blocks:    null,
    survivors: actualAtGate,
    note:      `buy_check events — expected ${expectedAtGate} from arithmetic; leakage=${silentLeakage}`,
  });
  waterfall.push({ stage: "Gate Pass → Trade Open",  blocks: gateBlocks, survivors: tradeOpens, note: "trade_open events" });
  waterfall.push({ stage: "Trade Closed (bot)",       blocks: null,       survivors: tradeCloses, note: TELEMETRY_RECONCILER_ENABLED
    ? "trade_close events (OANDA SL/TP closes captured via telemetry reconciler since Sprint 7.2)"
    : "trade_close events (TELEMETRY_RECONCILER=off — OANDA SL/TP closes NOT captured)" });

  // ── Dominant blocker identification ─────────────────────────────────────
  const blockMap = { cooldown, openTrade, correlation, disabled, spread, candleM5, exhaustion, spreadEdge, candleM1, pullback, margin, defense };
  const totalBlocks = Object.values(blockMap).reduce((a, b) => a + b, 0);
  const dominantBlocker = Object.entries(blockMap).sort((a, b) => b[1] - a[1])[0] || null;
  const terminalBlocker = pullback > 0 && checksTotal === 0 ? "pullback_block"
    : margin  > 0 && checksTotal === 0 ? "margin_block"
    : defense > 0 && checksTotal === 0 ? "defense_mode_skip"
    : checksTotal === 0 && silentLeakage > 0 ? "SILENT_STAGE (candle_block or open_trade_block — check leakage)"
    : checksTotal === 0 ? "UNKNOWN — all signals blocked before gate"
    : null;

  // ── Recent 20 rejected opportunities ─────────────────────────────────────
  // Union: signals that passed spread_edge but didn't trade.
  // Sources: pullback_block, margin_block, defense_mode_skip, entry_blocked_at_gate, almost_trade
  const pullbackRows  = await queryEvents({ type: "pullback_block",           date, limit: 500 });
  const marginRows    = await queryEvents({ type: "margin_block",             date, limit: 500 });
  const defenseRows   = await queryEvents({ type: "defense_mode_skip",        date, limit: 500 });
  const gateBlockRows = await queryEvents({ type: "entry_blocked_at_gate",    date, limit: 500 });
  const almostRows    = await queryEvents({ type: "almost_trade",             date, limit: 500 });

  const rejected = [
    ...pullbackRows.map(e => ({
      ts: e.ts, symbol: e.symbol, reason: "pullback_block",
      passScore: null, spread: e.data.spread || null,
      entryDistance: e.data.entryDistance || null,
      emaDistance: e.data.emaDistance || null,
      candleStrength: e.data.candleStrength || null,
      session: e.data.session || null,
      failedConditions: null, gateStatus: "PRE-GATE",
    })),
    ...marginRows.map(e => ({
      ts: e.ts, symbol: e.symbol, reason: "margin_block",
      passScore: null, spread: null,
      entryDistance: null, emaDistance: null, candleStrength: null,
      session: e.data.session || null,
      failedConditions: null, gateStatus: "PRE-GATE",
    })),
    ...defenseRows.map(e => ({
      ts: e.ts, symbol: e.symbol, reason: "defense_mode_skip",
      passScore: null, spread: null,
      entryDistance: null, emaDistance: e.data.emaDistance || null, candleStrength: null,
      session: e.data.session || null,
      failedConditions: null, gateStatus: "PRE-GATE",
    })),
    ...gateBlockRows.map(e => {
      const d = e.data;
      const m5b = d.m5Buy || {}; const m1b = d.m1Buy || {};
      const m5s = d.m5Sell || {}; const m1s = d.m1Sell || {};
      const buyScore  = [m5b.trend,m5b.close,m5b.candle,m5b.ema,m5b.strength,m1b.trend,m1b.candle,m1b.prev,m1b.close].filter(Boolean).length;
      const sellScore = [m5s.trend,m5s.close,m5s.candle,m5s.ema,m5s.strength,m1s.trend,m1s.candle,m1s.prev,m1s.close].filter(Boolean).length;
      return {
        ts: e.ts, symbol: e.symbol, reason: "gate_block",
        passScore: Math.max(buyScore, sellScore),
        spread: d.spread || null, entryDistance: d.entryDistance || null,
        emaDistance: d.emaDistance || null, candleStrength: d.candleStrength || null,
        session: d.session || null,
        failedConditions: [d.buyFirstFail, d.sellFirstFail].filter(Boolean).join(" / ") || null,
        gateStatus: "GATE_FAIL",
      };
    }),
    ...almostRows.map(e => ({
      ts: e.ts, symbol: e.symbol, reason: "almost_trade",
      passScore: e.data.passCount || null, spread: e.data.spread || null,
      entryDistance: e.data.entryDistance || null,
      emaDistance: e.data.emaDistance || null, candleStrength: e.data.candleStrength || null,
      session: e.data.session || null,
      failedConditions: (e.data.failedConditions || []).join(",") || null,
      gateStatus: "ALMOST",
    })),
  ]
    .sort((a, b) => new Date(b.ts) - new Date(a.ts))
    .slice(0, 20);

  // ── Telemetry taxonomy ───────────────────────────────────────────────────
  const taxonomy = {
    SIGNAL_DETECTED:   { event: "signal_detected",   count: detected,    note: "every strategy() call" },
    SIGNAL_FILTERED:   { event: "signal_filtered",   count: (await queryEvents({ type: "signal_filtered", date, limit: lim })).length, note: "sub-event on every block" },
    ORDER_CREATED:     { event: "N/A",               count: 0,           note: "market orders — no pending-order creation phase" },
    ORDER_CANCELLED:   { event: "N/A",               count: 0,           note: "no pending orders used" },
    ORDER_EXPIRED:     { event: "N/A",               count: 0,           note: "no pending orders used" },
    TRADE_EXECUTED:    { event: "trade_open",         count: tradeOpens,  note: "emitted on OANDA order fill" },
    TRADE_CLOSED_WIN:  { event: "trade_close[WIN]",  count: wins,        note: "classifyOutcome at query time" },
    TRADE_CLOSED_LOSS: { event: "trade_close[LOSS]", count: losses,      note: "classifyOutcome at query time" },
    TRADE_BREAKEVEN:   { event: "trade_close[BE]",   count: breakevens,  note: "classifyOutcome at query time" },
  };

  // ── Gaps / findings ──────────────────────────────────────────────────────
  const findings = [];
  if (checksTotal === 0 && detected > 0)
    findings.push({ severity: "CRITICAL", classification: "STRATEGY ISSUE", finding: `Checks=0 with ${detected} signals detected. Terminal blocker: ${terminalBlocker || "unknown"}. No signal survives all pre-filters.` });
  if (tradeOpens === 0 && checksTotal === 0)
    findings.push({ severity: "CRITICAL", classification: "STRATEGY ISSUE", finding: "Trades=0 is a direct consequence of Checks=0. If no signal reaches the gate, nothing can trade." });
  if (silentLeakage > 0)
    findings.push({ severity: "HIGH", classification: "TELEMETRY BUG", finding: `Silent stage leakage = ${silentLeakage} signals. Expected ${expectedAtGate} to reach gate based on block arithmetic but ${actualAtGate} buy_check events found. Candle-block or open_trade_block events may have been recently added — leakage will be 0 once Railway deploys this build.` });
  if (pullback > 0 && checksTotal === 0)
    findings.push({ severity: "HIGH", classification: "STRATEGY ISSUE", finding: `pullback_block is the terminal pre-gate filter with ${pullback} blocks and 0 checks. Structural contradiction: M5 momentum conditions require price movement that inherently places M1 price >1.5p from EMA9.` });
  if (totalBlocks > 0)
    findings.push({ severity: "INFO", classification: "SAFE", finding: `${totalBlocks} total pre-filter blocks confirms bot IS running and evaluating signals. Dominant blocker: ${dominantBlocker ? dominantBlocker[0] + " (" + dominantBlocker[1] + ")" : "none"}.` });
  if (TELEMETRY_RECONCILER_ENABLED) {
    const _trStats = telemetryReconciler.getStats();
    findings.push({ severity: "INFO", classification: "SAFE", finding: `OANDA-side closes (SL/TP/manual/margin) are captured by the telemetry reconciler (Sprint 7.2) as synthetic trade_close events. Reconciler: credsPresent=${_trStats.credsPresent} polls=${_trStats.pollCount} nativeMatched=${_trStats.nativeMatched} syntheticWritten=${_trStats.syntheticWritten}. See /api/telemetry/health.` });
  } else {
    findings.push({ severity: "INFO", classification: "TELEMETRY BUG", finding: "TELEMETRY_RECONCILER=off — OANDA SL/TP exits are NOT captured in telemetry. Trades closed by OANDA SL/TP orders do not emit trade_close events — this is the largest telemetry blind spot." });
  }
  findings.push({ severity: "INFO", classification: "SAFE", finding: "open_trade_block, candle_block events are newly added in this build. They were previously silent — will appear in future runs after Railway redeploys." });

  res.json({
    generated:      new Date().toISOString(),
    waterfall,
    blockBreakdown: { ...blockMap, total: totalBlocks },
    terminalBlocker,
    dominantBlocker: dominantBlocker ? { name: dominantBlocker[0], count: dominantBlocker[1] } : null,
    silentLeakage,
    checksTotal:    actualAtGate,
    gateBlocks,
    almostTrades:   almostN,
    tradeOpens,
    tradeCloses,
    wins, losses, breakevens,
    recentRejections: rejected,
    taxonomy,
    findings,
  });
});

// ── API: GET /api/weak-relaxed ────────────────────────────────────────────────
// Telemetry for the v39.4b WEAK RELAXED FILTER.
// Queries weak_relaxed_no_trend events (immediate log) and almost_trade_outcome
// events where failedConditions contains "weak_relaxed_no_trend" (15-min outcome).
// Returns: total rejected, by-symbol, by-session, would_have_won%, avg_move.
app.get("/api/weak-relaxed", async (req, res) => {
  const date     = req.query.date ? parseDate(req.query.date) : undefined;
  const rejected = await queryEvents({ type: "weak_relaxed_no_trend",   date, limit: 10000 });
  // BUGFIX (Sprint 7.1): same Promise-misuse as /api/insights — .filter() was
  // called on the Promise itself (TypeError → process crash via FILTERED tab).
  // Await first, then filter.
  const outcomes = (await queryEvents({ type: "almost_trade_outcome",    date, limit: 10000 }))
    .filter(o => Array.isArray(o.data.failedConditions) && o.data.failedConditions.includes("weak_relaxed_no_trend"));

  // ── per-symbol aggregation
  const bySymbol = {};
  for (const r of rejected) {
    const sym = r.data.symbol || "UNKNOWN";
    if (!bySymbol[sym]) bySymbol[sym] = { symbol: sym, rejected: 0, outcomes: 0, wins: 0, losses: 0, totalMove: 0 };
    bySymbol[sym].rejected++;
  }
  for (const o of outcomes) {
    const sym = o.data.symbol || "UNKNOWN";
    if (!bySymbol[sym]) bySymbol[sym] = { symbol: sym, rejected: 0, outcomes: 0, wins: 0, losses: 0, totalMove: 0 };
    bySymbol[sym].outcomes++;
    bySymbol[sym].totalMove += Math.abs(o.data.maxMovePips || 0);
    if (o.data.directionCorrect) bySymbol[sym].wins++;
    else                          bySymbol[sym].losses++;
  }
  const symbolStats = Object.values(bySymbol).map(s => ({
    symbol:          s.symbol,
    rejected:        s.rejected,
    outcomes:        s.outcomes,
    wouldHaveWonPct: s.outcomes ? parseFloat(((s.wins   / s.outcomes) * 100).toFixed(1)) : null,
    wouldHaveLostPct:s.outcomes ? parseFloat(((s.losses / s.outcomes) * 100).toFixed(1)) : null,
    avgMove:         s.outcomes ? parseFloat((s.totalMove / s.outcomes).toFixed(2))       : null,
  })).sort((a, b) => b.rejected - a.rejected);

  // ── per-session aggregation
  const bySess = {};
  for (const r of rejected) {
    const sess = r.data.session || "UNKNOWN";
    if (!bySess[sess]) bySess[sess] = { session: sess, rejected: 0, outcomes: 0, wins: 0, totalMove: 0 };
    bySess[sess].rejected++;
  }
  for (const o of outcomes) {
    const sess = o.data.session || "UNKNOWN";
    if (!bySess[sess]) bySess[sess] = { session: sess, rejected: 0, outcomes: 0, wins: 0, totalMove: 0 };
    bySess[sess].outcomes++;
    bySess[sess].totalMove += Math.abs(o.data.maxMovePips || 0);
    if (o.data.directionCorrect) bySess[sess].wins++;
  }
  const sessionStats = Object.values(bySess).map(s => ({
    session:         s.session,
    rejected:        s.rejected,
    outcomes:        s.outcomes,
    wouldHaveWonPct: s.outcomes ? parseFloat(((s.wins / s.outcomes) * 100).toFixed(1)) : null,
    avgMove:         s.outcomes ? parseFloat((s.totalMove / s.outcomes).toFixed(2))     : null,
  })).sort((a, b) => b.rejected - a.rejected);

  // ── overall outcome stats
  let totalWins = 0, totalOutcomes = outcomes.length, totalMove = 0;
  for (const o of outcomes) {
    if (o.data.directionCorrect) totalWins++;
    totalMove += Math.abs(o.data.maxMovePips || 0);
  }

  // ── recent rejections (last 50)
  const recent = rejected.slice(-50).reverse().map(r => ({
    ts:       r.ts,
    symbol:   r.data.symbol,
    session:  r.data.session,
    side:     r.data.side,
    passScore:r.data.passScore,
    spread:   r.data.spread,
    atrPips:  r.data.atrPips,
  }));

  res.json({
    totalRejected:    rejected.length,
    totalOutcomes,
    wouldHaveWonPct:  totalOutcomes ? parseFloat(((totalWins / totalOutcomes) * 100).toFixed(1)) : null,
    wouldHaveLostPct: totalOutcomes ? parseFloat((((totalOutcomes - totalWins) / totalOutcomes) * 100).toFixed(1)) : null,
    avgMove:          totalOutcomes ? parseFloat((totalMove / totalOutcomes).toFixed(2)) : null,
    symbolStats,
    sessionStats,
    recent,
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// SNOWBALL LAB — /api/lab/* endpoints
// ══════════════════════════════════════════════════════════════════════════════

// ── Shared helper: build closeMap from trade_close events ─────────────────────
async function buildCloseMap(limit = 5000) {
  try {
    return (await db.all(
      "SELECT data FROM events WHERE type='trade_close' ORDER BY id DESC LIMIT ?", limit
    )).reduce((m, r) => {
      try { const d = JSON.parse(r.data); if (d.signalId) m[d.signalId] = d; } catch (_) {}
      return m;
    }, {});
  } catch (_) { return {}; }
}

// ── Shared helper: virtual performance stats for one engine ───────────────────
function computeVirtualPerf(labEvents, closeMap) {
  // labEvents = raw DB rows for lab_shadow_X
  const decisions = labEvents.map(r => {
    try { return JSON.parse(r.data); } catch (_) { return null; }
  }).filter(Boolean);

  const decided    = decisions.filter(d => d.wouldTrade !== null && d.wouldTrade !== undefined);
  const wouldTrade = decided.filter(d => d.wouldTrade === true);
  const wouldSkip  = decided.filter(d => d.wouldTrade === false);
  const abstains   = decisions.length - decided.length;

  const resolved     = wouldTrade.filter(d => closeMap[d.signalId]);
  const resolvedSkip = wouldSkip.filter(d => closeMap[d.signalId]);

  const wins   = resolved.filter(d => (closeMap[d.signalId].profitPips || 0) > 1.0);
  const losses = resolved.filter(d => (closeMap[d.signalId].profitPips || 0) < 0);
  const be     = resolved.filter(d => { const p = closeMap[d.signalId].profitPips || 0; return p >= 0 && p <= 1.0; });

  const wl = wins.length + losses.length;
  const winRate = wl > 0 ? parseFloat(((wins.length / wl) * 100).toFixed(1)) : null;

  const totalProfit = resolved.reduce((s, d) => s + (closeMap[d.signalId].profitPips || 0), 0);
  const expectancy  = resolved.length > 0 ? parseFloat((totalProfit / resolved.length).toFixed(2)) : null;

  const posSum = wins.reduce((s, d) => s + (closeMap[d.signalId].profitPips || 0), 0);
  const negSum = Math.abs(losses.reduce((s, d) => s + (closeMap[d.signalId].profitPips || 0), 0));
  const profitFactor = negSum > 0 ? parseFloat((posSum / negSum).toFixed(2)) : null;

  const avgMFE = resolved.length > 0
    ? parseFloat((resolved.reduce((s, d) => s + (closeMap[d.signalId].peak || 0), 0) / resolved.length).toFixed(2)) : null;
  const avgMAE = resolved.length > 0
    ? parseFloat((resolved.reduce((s, d) => s + Math.abs(closeMap[d.signalId].mae || closeMap[d.signalId].maxAdverseExcursion || 0), 0) / resolved.length).toFixed(2)) : null;

  const avoidedLosses = resolvedSkip.filter(d => (closeMap[d.signalId].profitPips || 0) < 0).length;
  const avoidedWins   = resolvedSkip.filter(d => (closeMap[d.signalId].profitPips || 0) > 1.0).length;

  return {
    totalDecisions:  decided.length,
    abstains,
    wouldTradeCount: wouldTrade.length,
    wouldSkipCount:  wouldSkip.length,
    resolved:        resolved.length,
    wins:            wins.length,
    losses:          losses.length,
    breakevens:      be.length,
    winRate,
    expectancy,
    profitFactor,
    avgMFE,
    avgMAE,
    avoidedLosses,
    avoidedWins,
    resolvedSkip:    resolvedSkip.length,
  };
}

// ── GET /api/lab/overview ─────────────────────────────────────────────────────
app.get("/api/lab/overview", async (req, res) => {
  const limit = 5000;
  let rowsA = [], rowsB = [], rowsC = [], rowsComp = [];
  try { rowsA    = await db.all("SELECT data FROM events WHERE type='lab_shadow_a'    ORDER BY id DESC LIMIT ?", limit); } catch (_) {}
  try { rowsB    = await db.all("SELECT data FROM events WHERE type='lab_shadow_b'    ORDER BY id DESC LIMIT ?", limit); } catch (_) {}
  try { rowsC    = await db.all("SELECT data FROM events WHERE type='lab_shadow_c'    ORDER BY id DESC LIMIT ?", limit); } catch (_) {}
  try { rowsComp = await db.all("SELECT data FROM events WHERE type='lab_comparison'  ORDER BY id DESC LIMIT ?", limit); } catch (_) {}

  const parseAll = rows => rows.map(r => { try { return JSON.parse(r.data); } catch (_) { return null; } }).filter(Boolean);
  const dA = parseAll(rowsA);
  const dB = parseAll(rowsB);
  const dC = parseAll(rowsC);
  const dComp = parseAll(rowsComp);

  // Agreement rates
  const compDecided = dComp.filter(d => d.decidedEngines > 0);
  const avgAgreement = compDecided.length > 0
    ? parseFloat((compDecided.reduce((s, d) => s + (d.agreementPct || 0), 0) / compDecided.length).toFixed(1)) : null;
  const cautionFlags = dComp.filter(d => d.cautionFlag === true).length;

  // Engine A avg score
  const aScored = dA.filter(d => d.score != null);
  const avgScoreA = aScored.length > 0 ? parseFloat((aScored.reduce((s, d) => s + d.score, 0) / aScored.length).toFixed(1)) : null;

  // Engine B state breakdown
  const bStateCounts = {};
  for (const d of dB) { const s = d.marketState || "UNKNOWN"; bStateCounts[s] = (bStateCounts[s] || 0) + 1; }

  // Engine C abstain rate
  const cAbstains = dC.filter(d => d.confidence === "NONE").length;
  const cAbstainRate = dC.length > 0 ? parseFloat(((cAbstains / dC.length) * 100).toFixed(1)) : null;

  // Last processed timestamp
  let lastTs = null;
  try {
    const row = await db.get("SELECT ts FROM events WHERE type='lab_comparison' ORDER BY id DESC LIMIT 1");
    if (row) lastTs = row.ts;
  } catch (_) {}

  res.json({
    generated:       new Date().toISOString(),
    lastProcessedTs: lastTs,
    totalProcessed:  dComp.length,
    engineA:  { decisions: dA.length, wouldTrade: dA.filter(d => d.wouldTrade).length, avgScore: avgScoreA },
    engineB:  { decisions: dB.length, wouldTrade: dB.filter(d => d.wouldTrade).length, stateBreakdown: bStateCounts },
    engineC:  { decisions: dC.length, wouldTrade: dC.filter(d => d.wouldTrade === true).length, abstains: cAbstains, abstainRate: cAbstainRate },
    comparison: { total: dComp.length, avgAgreement, cautionFlags, cautionFlagRate: dComp.length > 0 ? parseFloat(((cautionFlags / dComp.length) * 100).toFixed(1)) : null },
  });
});

// ── GET /api/lab/shadow-a ─────────────────────────────────────────────────────
app.get("/api/lab/shadow-a", async (req, res) => {
  let rows = [];
  try { rows = await db.all("SELECT data FROM events WHERE type='lab_shadow_a' ORDER BY id DESC LIMIT 1000"); } catch (_) {}
  const decisions = rows.map(r => { try { return JSON.parse(r.data); } catch (_) { return null; } }).filter(Boolean);

  // Score distribution buckets: 0-20, 20-40, 40-60, 60-80, 80-100
  const dist = { "0-20": 0, "20-40": 0, "40-60": 0, "60-80": 0, "80-100": 0 };
  for (const d of decisions) {
    const s = d.score || 0;
    if      (s < 20)  dist["0-20"]++;
    else if (s < 40)  dist["20-40"]++;
    else if (s < 60)  dist["40-60"]++;
    else if (s < 80)  dist["60-80"]++;
    else              dist["80-100"]++;
  }

  // Confidence breakdown
  const conf = { HIGH: 0, MEDIUM: 0, LOW: 0 };
  for (const d of decisions) { if (conf[d.confidence] !== undefined) conf[d.confidence]++; }

  // By symbol
  const bySym = {};
  for (const d of decisions) {
    const sym = d.symbol || "?";
    if (!bySym[sym]) bySym[sym] = { symbol: sym, count: 0, scoreSum: 0, wouldTrade: 0 };
    bySym[sym].count++;
    bySym[sym].scoreSum += d.score || 0;
    if (d.wouldTrade) bySym[sym].wouldTrade++;
  }

  // By session
  const bySess = {};
  for (const d of decisions) {
    const sess = d.session || "?";
    if (!bySess[sess]) bySess[sess] = { session: sess, count: 0, scoreSum: 0, wouldTrade: 0 };
    bySess[sess].count++;
    bySess[sess].scoreSum += d.score || 0;
    if (d.wouldTrade) bySess[sess].wouldTrade++;
  }

  const toAvgRows = (obj, key) => Object.values(obj).map(s => ({
    ...s, avgScore: s.count > 0 ? parseFloat((s.scoreSum / s.count).toFixed(1)) : null,
    wouldTradePct: s.count > 0 ? parseFloat(((s.wouldTrade / s.count) * 100).toFixed(1)) : null,
  })).sort((a, b) => b.count - a.count);

  const wouldTradeCount = decisions.filter(d => d.wouldTrade).length;
  const avgScore = decisions.length > 0 ? parseFloat((decisions.reduce((s, d) => s + (d.score || 0), 0) / decisions.length).toFixed(1)) : null;

  res.json({
    generated:      new Date().toISOString(),
    totalDecisions: decisions.length,
    wouldTradeCount,
    wouldSkipCount: decisions.filter(d => !d.wouldTrade).length,
    wouldTradePct:  decisions.length > 0 ? parseFloat(((wouldTradeCount / decisions.length) * 100).toFixed(1)) : null,
    avgScore,
    scoreDistribution: dist,
    confidenceBreakdown: conf,
    bySymbol:  toAvgRows(bySym,  "symbol"),
    bySession: toAvgRows(bySess, "session"),
    recent: decisions.slice(0, 50).map(d => ({
      ts: d.sourceTs, symbol: d.symbol, session: d.session, side: d.side,
      score: d.score, confidence: d.confidence, wouldTrade: d.wouldTrade, reason: d.reason,
      entryGate: d.entryGate, spread: d.spread, atrPips: d.atrPips, emaDistance: d.emaDistance,
    })),
  });
});

// ── GET /api/lab/shadow-b ─────────────────────────────────────────────────────
app.get("/api/lab/shadow-b", async (req, res) => {
  let rows = [];
  try { rows = await db.all("SELECT data FROM events WHERE type='lab_shadow_b' ORDER BY id DESC LIMIT 1000"); } catch (_) {}
  const decisions = rows.map(r => { try { return JSON.parse(r.data); } catch (_) { return null; } }).filter(Boolean);

  const states = {};
  for (const d of decisions) {
    const s = d.marketState || "UNKNOWN";
    if (!states[s]) states[s] = { state: s, count: 0, wouldTrade: 0 };
    states[s].count++;
    if (d.wouldTrade) states[s].wouldTrade++;
  }

  const bySession = {};
  for (const d of decisions) {
    const sess = d.session || "?";
    if (!bySession[sess]) bySession[sess] = {};
    bySession[sess][d.marketState || "UNKNOWN"] = (bySession[sess][d.marketState || "UNKNOWN"] || 0) + 1;
  }

  const wouldTradeCount = decisions.filter(d => d.wouldTrade).length;

  res.json({
    generated:      new Date().toISOString(),
    totalDecisions: decisions.length,
    wouldTradeCount,
    wouldSkipCount: decisions.filter(d => !d.wouldTrade).length,
    wouldTradePct:  decisions.length > 0 ? parseFloat(((wouldTradeCount / decisions.length) * 100).toFixed(1)) : null,
    stateBreakdown: Object.values(states).sort((a, b) => b.count - a.count),
    bySession,
    recent: decisions.slice(0, 50).map(d => ({
      ts: d.sourceTs, symbol: d.symbol, session: d.session, side: d.side,
      marketState: d.marketState, confidence: d.confidence, wouldTrade: d.wouldTrade, reason: d.reason,
      atrPips: d.atrPips, emaDistance: d.emaDistance, candleStrength: d.candleStrength, spread: d.spread,
    })),
  });
});

// ── GET /api/lab/shadow-c ─────────────────────────────────────────────────────
app.get("/api/lab/shadow-c", async (req, res) => {
  let rows = [];
  try { rows = await db.all("SELECT data FROM events WHERE type='lab_shadow_c' ORDER BY id DESC LIMIT 1000"); } catch (_) {}
  const decisions = rows.map(r => { try { return JSON.parse(r.data); } catch (_) { return null; } }).filter(Boolean);

  const confBreak = { HIGH: 0, MEDIUM: 0, LOW: 0, NONE: 0 };
  for (const d of decisions) { const c = d.confidence || "NONE"; if (confBreak[c] !== undefined) confBreak[c]++; }

  const decidedC = decisions.filter(d => d.confidence !== "NONE");
  const wouldTradeCount = decisions.filter(d => d.wouldTrade === true).length;

  const avgWr = decidedC.length > 0
    ? parseFloat((decidedC.reduce((s, d) => s + (d.historicalWinrate || 0), 0) / decidedC.length).toFixed(1)) : null;
  const avgExp = decidedC.length > 0
    ? parseFloat((decidedC.reduce((s, d) => s + (d.historicalExpectancy || 0), 0) / decidedC.length).toFixed(2)) : null;

  res.json({
    generated:        new Date().toISOString(),
    totalDecisions:   decisions.length,
    decidedCount:     decidedC.length,
    abstainCount:     confBreak.NONE,
    abstainRate:      decisions.length > 0 ? parseFloat(((confBreak.NONE / decisions.length) * 100).toFixed(1)) : null,
    wouldTradeCount,
    wouldSkipCount:   decisions.filter(d => d.wouldTrade === false).length,
    avgHistoricalWinrate: avgWr,
    avgHistoricalExpectancy: avgExp,
    confidenceBreakdown: confBreak,
    recent: decisions.slice(0, 50).map(d => ({
      ts: d.sourceTs, symbol: d.symbol, session: d.session, side: d.side,
      wouldTrade: d.wouldTrade, confidence: d.confidence, reason: d.reason,
      historicalWinrate: d.historicalWinrate, historicalExpectancy: d.historicalExpectancy,
      kNeighbours: d.kNeighbours, avgSimilarity: d.avgSimilarity,
      profitFactor: d.profitFactor, datasetSize: d.datasetSize,
    })),
  });
});

// ── GET /api/lab/comparison ───────────────────────────────────────────────────
app.get("/api/lab/comparison", async (req, res) => {
  let rows = [];
  try { rows = await db.all("SELECT data FROM events WHERE type='lab_comparison' ORDER BY id DESC LIMIT 1000"); } catch (_) {}
  const comps = rows.map(r => { try { return JSON.parse(r.data); } catch (_) { return null; } }).filter(Boolean);

  const withDecisions = comps.filter(c => c.decidedEngines > 0);
  const allAgreeCount = comps.filter(c => c.allAgree).length;
  const cautionCount  = comps.filter(c => c.cautionFlag).length;
  const avgAgreement  = withDecisions.length > 0
    ? parseFloat((withDecisions.reduce((s, c) => s + (c.agreementPct || 0), 0) / withDecisions.length).toFixed(1)) : null;

  // Engine-level agreement with live
  const aAgree = comps.filter(c => c.engineADecision === true).length;
  const bAgree = comps.filter(c => c.engineBDecision === true).length;
  const cAgree = comps.filter(c => c.engineCDecision === true && c.engineCDecision !== null).length;
  const cDecided = comps.filter(c => c.engineCDecision !== null).length;

  // By symbol
  const bySym = {};
  for (const c of comps) {
    const sym = c.symbol || "?";
    if (!bySym[sym]) bySym[sym] = { symbol: sym, count: 0, cautionCount: 0, agreeSum: 0 };
    bySym[sym].count++;
    if (c.cautionFlag) bySym[sym].cautionCount++;
    if (c.agreementPct != null) bySym[sym].agreeSum += c.agreementPct;
  }

  res.json({
    generated:       new Date().toISOString(),
    totalComparisons: comps.length,
    avgAgreementPct: avgAgreement,
    allAgreeCount,
    allAgreePct: comps.length > 0 ? parseFloat(((allAgreeCount / comps.length) * 100).toFixed(1)) : null,
    cautionFlagCount: cautionCount,
    cautionFlagPct: comps.length > 0 ? parseFloat(((cautionCount / comps.length) * 100).toFixed(1)) : null,
    engineAgreement: {
      A: { agree: aAgree, pct: comps.length > 0 ? parseFloat(((aAgree / comps.length) * 100).toFixed(1)) : null },
      B: { agree: bAgree, pct: comps.length > 0 ? parseFloat(((bAgree / comps.length) * 100).toFixed(1)) : null },
      C: { agree: cAgree, decided: cDecided, pct: cDecided > 0 ? parseFloat(((cAgree / cDecided) * 100).toFixed(1)) : null },
    },
    bySymbol: Object.values(bySym).map(s => ({
      symbol: s.symbol, count: s.count, cautionCount: s.cautionCount,
      cautionRate: s.count > 0 ? parseFloat(((s.cautionCount / s.count) * 100).toFixed(1)) : null,
      avgAgreement: s.count > 0 ? parseFloat((s.agreeSum / s.count).toFixed(1)) : null,
    })).sort((a, b) => b.count - a.count),
    recent: comps.slice(0, 50).map(c => ({
      ts: c.sourceTs, symbol: c.symbol, session: c.session, side: c.side,
      engineADecision: c.engineADecision, engineAScore: c.engineAScore,
      engineBDecision: c.engineBDecision, engineBState: c.engineBState,
      engineCDecision: c.engineCDecision, engineCWinrate: c.engineCWinrate,
      engineDDecision: c.engineDDecision, engineDVoteScore: c.engineDVoteScore,
      agreementPct: c.agreementPct, allAgree: c.allAgree, cautionFlag: c.cautionFlag,
    })),
  });
});

// ── GET /api/lab/virtual-performance ─────────────────────────────────────────
app.get("/api/lab/virtual-performance", async (req, res) => {
  let rawA = [], rawB = [], rawC = [], rawD = [];
  try { rawA = await db.all("SELECT data FROM events WHERE type='lab_shadow_a' ORDER BY id DESC LIMIT 5000"); } catch (_) {}
  try { rawB = await db.all("SELECT data FROM events WHERE type='lab_shadow_b' ORDER BY id DESC LIMIT 5000"); } catch (_) {}
  try { rawC = await db.all("SELECT data FROM events WHERE type='lab_shadow_c' ORDER BY id DESC LIMIT 5000"); } catch (_) {}
  try { rawD = await db.all("SELECT data FROM events WHERE type='lab_shadow_d' ORDER BY id DESC LIMIT 5000"); } catch (_) {}

  const closeMap = await buildCloseMap(10000);

  // Live bot stats (from trade_close events directly)
  const allCloses = Object.values(closeMap);
  const liveWins   = allCloses.filter(d => (d.profitPips || 0) > 1.0).length;
  const liveLosses = allCloses.filter(d => (d.profitPips || 0) < 0).length;
  const liveBE     = allCloses.filter(d => { const p = d.profitPips || 0; return p >= 0 && p <= 1.0; }).length;
  const liveWL     = liveWins + liveLosses;
  const liveWR     = liveWL > 0 ? parseFloat(((liveWins / liveWL) * 100).toFixed(1)) : null;
  const liveTotalProfit = allCloses.reduce((s, d) => s + (d.profitPips || 0), 0);
  const liveExp    = allCloses.length > 0 ? parseFloat((liveTotalProfit / allCloses.length).toFixed(2)) : null;
  const livePosSum = allCloses.filter(d => (d.profitPips || 0) > 0).reduce((s, d) => s + d.profitPips, 0);
  const liveNegSum = Math.abs(allCloses.filter(d => (d.profitPips || 0) < 0).reduce((s, d) => s + d.profitPips, 0));
  const livePF     = liveNegSum > 0 ? parseFloat((livePosSum / liveNegSum).toFixed(2)) : null;
  const liveMFE    = allCloses.length > 0 ? parseFloat((allCloses.reduce((s, d) => s + (d.peak || 0), 0) / allCloses.length).toFixed(2)) : null;

  res.json({
    generated:  new Date().toISOString(),
    live: {
      label: "LIVE BOT", trades: allCloses.length, wins: liveWins, losses: liveLosses, breakevens: liveBE,
      winRate: liveWR, expectancy: liveExp, profitFactor: livePF, avgMFE: liveMFE,
    },
    engineA: { label: "Engine A — Quality Score",  ...computeVirtualPerf(rawA, closeMap) },
    engineB: { label: "Engine B — Market Context", ...computeVirtualPerf(rawB, closeMap) },
    engineC: { label: "Engine C — KNN Memory",     ...computeVirtualPerf(rawC, closeMap) },
    engineD: { label: "Engine D — Meta Engine",    ...computeVirtualPerf(rawD, closeMap) },
  });
});

// ── GET /api/lab/engine-ranking ───────────────────────────────────────────────
app.get("/api/lab/engine-ranking", async (req, res) => {
  let rawA = [], rawB = [], rawC = [], rawD = [];
  try { rawA = await db.all("SELECT data FROM events WHERE type='lab_shadow_a' ORDER BY id DESC LIMIT 5000"); } catch (_) {}
  try { rawB = await db.all("SELECT data FROM events WHERE type='lab_shadow_b' ORDER BY id DESC LIMIT 5000"); } catch (_) {}
  try { rawC = await db.all("SELECT data FROM events WHERE type='lab_shadow_c' ORDER BY id DESC LIMIT 5000"); } catch (_) {}
  try { rawD = await db.all("SELECT data FROM events WHERE type='lab_shadow_d' ORDER BY id DESC LIMIT 5000"); } catch (_) {}

  const closeMap = await buildCloseMap(10000);

  const perfA = computeVirtualPerf(rawA, closeMap);
  const perfB = computeVirtualPerf(rawB, closeMap);
  const perfC = computeVirtualPerf(rawC, closeMap);
  const perfD = computeVirtualPerf(rawD, closeMap);

  // Live bot reference
  const allCloses = Object.values(closeMap);
  const liveWins   = allCloses.filter(d => (d.profitPips || 0) > 1.0).length;
  const liveLosses = allCloses.filter(d => (d.profitPips || 0) < 0).length;
  const liveWL     = liveWins + liveLosses;
  const liveWR     = liveWL > 0 ? parseFloat(((liveWins / liveWL) * 100).toFixed(1)) : null;
  const liveExp    = allCloses.length > 0 ? parseFloat((allCloses.reduce((s, d) => s + (d.profitPips || 0), 0) / allCloses.length).toFixed(2)) : null;

  // Rank engines by expectancy (most reliable indicator)
  const engines = [
    { id: "ENGINE_A", label: "Engine A — Quality Score",  ...perfA },
    { id: "ENGINE_B", label: "Engine B — Market Context", ...perfB },
    { id: "ENGINE_C", label: "Engine C — KNN Memory",     ...perfC },
    { id: "ENGINE_D", label: "Engine D — Meta Engine",    ...perfD },
  ].sort((a, b) => {
    // Sort by expectancy (null last), then winRate
    if (a.expectancy == null && b.expectancy == null) return 0;
    if (a.expectancy == null) return 1;
    if (b.expectancy == null) return -1;
    return b.expectancy - a.expectancy;
  });

  // Add rank
  engines.forEach((e, i) => { e.rank = i + 1; });

  res.json({
    generated:   new Date().toISOString(),
    note:        "Ranking based on virtual expectancy. Minimum 10 resolved trades required for reliable ranking. Engine C and D abstain when data is insufficient — lower totalDecisions is expected for both.",
    liveBot:     { label: "LIVE BOT (reference)", winRate: liveWR, expectancy: liveExp, trades: allCloses.length },
    engines,
    dataQualityNote: allCloses.length < 50
      ? "INSUFFICIENT_DATA — fewer than 50 closed trades. Rankings are unreliable. Collect more data before interpreting results."
      : allCloses.length < 200 ? "LOW_DATA — fewer than 200 closed trades. Treat rankings as indicative only." : "ADEQUATE",
  });
});

// ── GET /api/shadow/status ────────────────────────────────────────────────────
app.get("/api/shadow/status", async (req, res) => {
  const mem  = await getShadowMemoryStats();
  const dbSt = await getDbStats();
  res.json({
    generated:     new Date().toISOString(),
    shadowMode:    mem.mode,
    gateActive:    mem.mode === "GATE",
    dataCollection: {
      closedTrades:    mem.closedTrades,
      target:          mem.dataCollectionTarget,
      progressPct:     mem.dataCollectionPct,
      ready:           mem.dataCollectionReady,
      note:            mem.dataCollectionReady
        ? "Dataset mature — consider switching to GATE mode via POST /api/shadow/mode"
        : `Collecting data: ${mem.closedTrades}/${mem.dataCollectionTarget} closed trades (${mem.dataCollectionPct}%)`,
    },
    memoryCounts: mem.counts,
    gateStats: {
      evaluations: mem.gateEvals,
      blocks:      mem.gateBlocks,
      blockRate:   mem.gateEvals > 0 ? parseFloat(((mem.gateBlocks / mem.gateEvals) * 100).toFixed(1)) : null,
    },
    database: {
      path:             dbSt.path,
      dataDirExplicit:  DATA_DIR_EXPLICIT,
      persistent:       DATA_DIR_EXPLICIT,
      totalEvents:      dbSt.total,
      oldest:           dbSt.oldest,
      newest:           dbSt.newest,
      storageBudget:     dbSt.storage,
      persistenceNote:  DATA_DIR_EXPLICIT
        ? "✓ DATA_DIR explicitly set — data persists across Railway redeploys"
        : "⚠ DATA_DIR not set — data is EPHEMERAL on Railway. Add Volume at /data and set DATA_DIR=/data",
    },
    failSafe: "active — shadow errors always allow live execution",
  });
});

// ── POST /api/shadow/mode ─────────────────────────────────────────────────────
app.post("/api/shadow/mode", express.json(), async (req, res) => {
  const { mode } = req.body || {};
  if (!mode) return res.status(400).json({ error: "mode required: OBSERVE or GATE" });
  try {
    setShadowMode(mode);
    res.json({ ok: true, mode: getShadowMode(), message: `Shadow mode switched to ${getShadowMode()}` });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── POST /api/system/backup ───────────────────────────────────────────────────
app.post("/api/system/backup", async (_req, res) => {
  const result = await backupDatabase();
  if (result.ok) res.json({ ok: true, path: result.path });
  else           res.status(500).json({ ok: false, error: result.error });
});

// ── GET /api/lab/unified-report ───────────────────────────────────────────────
app.get("/api/lab/unified-report", async (req, res) => {
  const limit = 2000;
  const parse = rows => rows.map(r => { try { return JSON.parse(r.data); } catch (_) { return null; } }).filter(Boolean);

  let dA = [], dB = [], dC = [], dD = [], dComp = [], dGate = [];
  try { dA    = parse(await db.all("SELECT data FROM events WHERE type='lab_shadow_a'    ORDER BY id DESC LIMIT ?", limit)); } catch (_) {}
  try { dB    = parse(await db.all("SELECT data FROM events WHERE type='lab_shadow_b'    ORDER BY id DESC LIMIT ?", limit)); } catch (_) {}
  try { dC    = parse(await db.all("SELECT data FROM events WHERE type='lab_shadow_c'    ORDER BY id DESC LIMIT ?", limit)); } catch (_) {}
  try { dD    = parse(await db.all("SELECT data FROM events WHERE type='lab_shadow_d'    ORDER BY id DESC LIMIT ?", limit)); } catch (_) {}
  try { dComp = parse(await db.all("SELECT data FROM events WHERE type='lab_comparison'  ORDER BY id DESC LIMIT ?", limit)); } catch (_) {}
  try { dGate = parse(await db.all("SELECT data FROM events WHERE type='shadow_gate_eval' ORDER BY id DESC LIMIT 500")); } catch (_) {}

  const closeMap = await buildCloseMap(5000);
  const allCloses = Object.values(closeMap);

  const mem = await getShadowMemoryStats();

  const snapshot = (arr) => {
    if (!arr.length) return null;
    const trade = arr.filter(d => d.wouldTrade === true).length;
    const skip  = arr.filter(d => d.wouldTrade === false).length;
    const abs   = arr.filter(d => d.wouldTrade == null).length;
    return { n: arr.length, trade, skip, abstain: abs,
             tradePct: arr.length ? parseFloat(((trade/arr.length)*100).toFixed(1)) : null };
  };

  res.json({
    generated:      new Date().toISOString(),
    shadowMode:     mem.mode,
    dataCollection: { closedTrades: mem.closedTrades, target: mem.dataCollectionTarget, pct: mem.dataCollectionPct },
    engineA:   snapshot(dA),
    engineB:   snapshot(dB),
    engineC:   snapshot(dC),
    engineD:   snapshot(dD),
    comparison: {
      n:            dComp.length,
      allAgree:     dComp.filter(d => d.allAgree).length,
      cautionFlags: dComp.filter(d => d.cautionFlag).length,
    },
    gate: {
      evals:  dGate.length,
      blocks: dGate.filter(d => d.blocked).length,
      recent: dGate.slice(0, 10).map(d => ({
        symbol: d.symbol, session: d.session, side: d.side,
        mode: d.mode, engineDDecision: d.engineDDecision,
        engineDConfidence: d.engineDConfidence, blocked: d.blocked,
      })),
    },
    liveBot: {
      closedTrades: allCloses.length,
      wins:   allCloses.filter(d => (d.profitPips||0) >  1.0).length,
      losses: allCloses.filter(d => (d.profitPips||0) <  0).length,
      expectancy: allCloses.length > 0
        ? parseFloat((allCloses.reduce((s,d) => s+(d.profitPips||0), 0) / allCloses.length).toFixed(2)) : null,
    },
  });
});

// ── GET /api/shadowm/status ───────────────────────────────────────────────────
app.get("/api/shadowm/status", async (req, res) => {
  try {
    const stats = await getShadowMStats();
    res.json({ ok: true, module: "Shadow M", mode: "OBSERVE", stats });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── GET /api/shadowm/trades ───────────────────────────────────────────────────
app.get("/api/shadowm/trades", async (req, res) => {
  try {
    const limit  = Math.min(parseInt(req.query.limit  || "100", 10), 500);
    const offset = parseInt(req.query.offset || "0", 10);
    const trades = await getShadowMTrades({ limit, offset });
    res.json({ ok: true, trades, total: trades.length });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── GET /api/shadowm/active ───────────────────────────────────────────────────
app.get("/api/shadowm/active", async (req, res) => {
  try {
    const trades = await getShadowMTrades({ limit: 50, openOnly: true });
    res.json({ ok: true, active: trades.length, trades });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── GET /api/shadowm/dashboard ────────────────────────────────────────────────
// Used by the Exit Lab UI — stats + recent closed trades in one call.
app.get("/api/shadowm/dashboard", async (req, res) => {
  try {
    const stats  = await getShadowMStats();
    const trades = await getShadowMTrades({ limit: 50 });
    res.json({ ok: true, stats, trades });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── GET /api/shadowm/diag ─────────────────────────────────────────────────────
// Real-time diagnostic state — shows exactly where data is lost and why.
// Hit this endpoint after deploy to see the full picture without digging logs.
app.get("/api/shadowm/diag", async (req, res) => {
  try {
    const [smTotal, smOpen, smClosed, evtOpens, evtCloses, evtMaxId, cursors, recentOpens] =
      await Promise.all([
        db.get("SELECT COUNT(*) AS n FROM shadowm_trades"),
        db.get("SELECT COUNT(*) AS n FROM shadowm_trades WHERE exit_time IS NULL"),
        db.get("SELECT COUNT(*) AS n FROM shadowm_trades WHERE exit_time IS NOT NULL"),
        db.get("SELECT COUNT(*) AS n FROM events WHERE type='trade_open'"),
        db.get("SELECT COUNT(*) AS n FROM events WHERE type='trade_close'"),
        db.get("SELECT MAX(id) AS id FROM events"),
        db.all("SELECT id, data FROM events WHERE type='shadowm_cursor' ORDER BY id DESC LIMIT 5"),
        db.all("SELECT id, ts, data FROM events WHERE type='trade_open' ORDER BY id DESC LIMIT 10"),
      ]);

    const parsedCursors = cursors.map(c => {
      try {
        const d = typeof c.data === "string" ? JSON.parse(c.data) : c.data;
        return { eventsId: c.id, lastId: d.lastId, newOpens: d.newOpens, newSnaps: d.newSnaps, newCloses: d.newCloses };
      } catch (_) { return { eventsId: c.id, error: "parse_failed" }; }
    });

    const parsedOpens = recentOpens.map(r => {
      try {
        const d = typeof r.data === "string" ? JSON.parse(r.data) : r.data;
        const sid = d.signalId ?? null;
        return {
          eventsId:       r.id,
          ts:             r.ts,
          signalId:       sid,
          symbol:         d.symbol ?? null,
          side:           d.side ?? null,
          nullSignalId:   sid === null,
          inShadowM_trades: shadowM._knownSids.has(sid),
          inActive:         shadowM._active.has(sid),
          belowCursor:      r.id <= shadowM._lastId,
        };
      } catch (_) { return { eventsId: r.id, error: "parse_failed" }; }
    });

    const hiddenBelowCursor = parsedOpens.filter(o => o.belowCursor && !o.inShadowM_trades).length;
    const nullSids          = parsedOpens.filter(o => o.nullSignalId).length;
    const knownNotActive    = [...shadowM._knownSids].filter(sid => !shadowM._active.has(sid)).length;

    res.json({
      ok: true,
      shadowM_process: {
        lastId:         shadowM._lastId,
        activeCount:    shadowM._active.size,
        knownSidCount:  shadowM._knownSids.size,
        pollCount:      shadowM._pollCount,
        activeTrades:   [...shadowM._active.values()].map(t => ({
          signalId:   t.signalId,
          symbol:     t.symbol,
          side:       t.side,
          entryTime:  t.entryTime,
          mfe:        t.mfe,
          tickCount:  t.tickCount,
        })),
      },
      db_shadowm_trades: {
        total:  smTotal?.n  ?? 0,
        open:   smOpen?.n   ?? 0,
        closed: smClosed?.n ?? 0,
      },
      db_events: {
        trade_open:  evtOpens?.n  ?? 0,
        trade_close: evtCloses?.n ?? 0,
        max_id:      evtMaxId?.id ?? 0,
      },
      cursors:    parsedCursors,
      recentTradeOpenEvents: parsedOpens,
      diagnosis: {
        shadowM_sees_N_active:      shadowM._active.size,
        exit_lab_sees_N_total:      smTotal?.n ?? 0,
        events_have_N_trade_opens:  evtOpens?.n ?? 0,
        in_recent_10_opens: {
          null_signalId_count:          nullSids,
          below_cursor_not_in_shadowM:  hiddenBelowCursor,
          known_but_not_active:         knownNotActive,
        },
        explanation: [
          smTotal?.n === 0
            ? "shadowm_trades is EMPTY — either first run or table was reset"
            : null,
          evtOpens?.n === 0
            ? "CRITICAL: events table has 0 trade_open rows — historical trades were on SQLite/ephemeral storage, not PostgreSQL"
            : null,
          parsedCursors.length > 0
            ? `cursor exists (lastId=${parsedCursors[0].lastId}) — events with id≤${parsedCursors[0].lastId} are INVISIBLE to _poll() unless already in shadowm_trades`
            : "no cursor — _poll() starts from id=0 (full historical replay)",
          nullSids > 0
            ? `${nullSids} of last 10 trade_opens have null signalId — those trades are permanently invisible to Shadow M`
            : null,
          hiddenBelowCursor > 0
            ? `${hiddenBelowCursor} of last 10 trade_opens are BELOW cursor AND missing from shadowm_trades — PERMANENTLY LOST`
            : null,
        ].filter(Boolean),
      },
    });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── GET /api/lab/shadow-d ─────────────────────────────────────────────────────
app.get("/api/lab/shadow-d", async (req, res) => {
  let rows = [];
  try {
    rows = await db.all("SELECT ts,data FROM events WHERE type='lab_shadow_d' ORDER BY id DESC LIMIT 2000");
  } catch (_) {}

  const all = rows.map(r => {
    try { const d = JSON.parse(r.data); d._ts = r.ts; return d; } catch (_) { return null; }
  }).filter(Boolean);

  const abstains       = all.filter(d => d.wouldTrade === null || d.wouldTrade === undefined);
  const decided        = all.filter(d => d.wouldTrade !== null  && d.wouldTrade !== undefined);
  const wouldTrade     = decided.filter(d => d.wouldTrade === true);
  const wouldSkip      = decided.filter(d => d.wouldTrade === false);

  const totalDecisions = all.length;
  const abstainCount   = abstains.length;
  const decidedCount   = decided.length;
  const wouldTradeCount = wouldTrade.length;
  const wouldSkipCount  = wouldSkip.length;
  const abstainRate    = totalDecisions > 0 ? parseFloat(((abstainCount / totalDecisions) * 100).toFixed(1)) : null;

  const withScore  = all.filter(d => d.metaVoteScore != null);
  const avgVoteScore = withScore.length > 0
    ? parseFloat((withScore.reduce((s, d) => s + d.metaVoteScore, 0) / withScore.length).toFixed(3)) : null;

  const withW    = all.filter(d => d.weightA != null);
  const avgWeightA = withW.length > 0 ? parseFloat((withW.reduce((s, d) => s + d.weightA, 0) / withW.length).toFixed(3)) : null;
  const avgWeightB = withW.length > 0 ? parseFloat((withW.reduce((s, d) => s + d.weightB, 0) / withW.length).toFixed(3)) : null;
  const avgWeightC = withW.length > 0 ? parseFloat((withW.reduce((s, d) => s + d.weightC, 0) / withW.length).toFixed(3)) : null;

  const confCounts = {};
  for (const d of all) { const c = d.confidence || "NONE"; confCounts[c] = (confCounts[c] || 0) + 1; }

  const regimeCounts = {};
  for (const d of all) { const r = d.regime || "UNKNOWN"; regimeCounts[r] = (regimeCounts[r] || 0) + 1; }

  const symMap = {};
  for (const d of all) {
    const s = d.symbol || "UNKNOWN";
    if (!symMap[s]) symMap[s] = { symbol: s, count: 0, trade: 0, skip: 0, abstain: 0, voteSum: 0, voteN: 0 };
    symMap[s].count++;
    if (d.wouldTrade === true)       symMap[s].trade++;
    else if (d.wouldTrade === false) symMap[s].skip++;
    else                             symMap[s].abstain++;
    if (d.metaVoteScore != null)    { symMap[s].voteSum += d.metaVoteScore; symMap[s].voteN++; }
  }
  const bySymbol = Object.values(symMap).map(s => ({
    ...s,
    avgVoteScore: s.voteN > 0 ? parseFloat((s.voteSum / s.voteN).toFixed(3)) : null,
  })).sort((a, b) => b.count - a.count);

  res.json({
    generated: new Date().toISOString(),
    totalDecisions, abstainCount, decidedCount, wouldTradeCount, wouldSkipCount,
    abstainRate, avgVoteScore, avgWeightA, avgWeightB, avgWeightC,
    confCounts, regimeCounts, bySymbol,
    engineStatus: "live — weights learned per (symbol, session); cold-start = equal 1/3",
    recent: all.slice(0, 20).map(d => ({
      ts:            d._ts,      symbol:        d.symbol,
      session:       d.session,  side:          d.side,
      wouldTrade:    d.wouldTrade, confidence:  d.confidence,
      metaVoteScore: d.metaVoteScore, weightA:  d.weightA,
      weightB:       d.weightB,  weightC:       d.weightC,
      regime:        d.regime,   decidedEngines: d.decidedEngines,
      agreeCount:    d.agreeCount, reason:      d.reason,
    })),
  });
});

// ── API: POST /api/admin/shadowm/force-close ──────────────────────────────────
// C-2 mitigation: manually inject a synthetic trade_close for a ghost signalId
// that exists in Shadow M _active but has no corresponding OANDA trade.
// Use when OANDA rejected an order but logEvent(trade_open) already fired,
// leaving Shadow M tracking a position that will never naturally close.
//
// Body: { "signalId": "...", "reason": "admin_force_close" }
app.post("/api/admin/shadowm/force-close", express.json(), async (req, res) => {
  try {
    const { signalId, reason = "admin_force_close", profitPips = 0 } = req.body || {};
    if (!signalId || typeof signalId !== "string") {
      return res.status(400).json({ ok: false, error: "signalId (string) required" });
    }

    // Write a synthetic trade_close — Shadow M's next poll will pick it up and
    // call _onClose(), removing the ghost from _active and shadowm_trades.
    logEvent({
      type:       "trade_close",
      signalId,
      profitPips,
      outcome:    profitPips > 1.0 ? "WIN" : profitPips < 0 ? "LOSS" : "BREAKEVEN",
      reason:     reason || "admin_force_close",
      duration:   0,
      peak:       0,
      mfe:        0,
      mae:        0,
      adminClose: true,
    });

    console.log(`[SERVER ADMIN] Synthetic trade_close written for ghost signalId=${signalId}`);
    res.json({ ok: true, signalId, message: "Synthetic trade_close written — Shadow M will process within 5s" });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── API: GET /api/healthz/persistence ─────────────────────────────────────────
// Reports persistence health: event counts, Shadow M state, cursor, shadow mode.
// Used to verify zero-data-loss guarantee after Railway restart/deploy.
app.get("/api/healthz/persistence", async (req, res) => {
  try {
    const types = [
      "trade_open", "trade_close", "trade_state_snapshot",
      "shadowm_open", "shadowm_close", "shadowm_cursor",
      "shadow_mode_change", "shadow_gate_eval", "shadow_gate_block",
      "lab_comparison",
      "exit_engine_x_open", "exit_engine_x_evaluation", "exit_engine_x_vote",
      "exit_engine_x_decision", "exit_engine_x_lifecycle", "exit_engine_x_close",
    ];
    const counts = {};
    for (const t of types) {
      try {
        counts[t] = (await db.get("SELECT COUNT(*) AS n FROM events WHERE type=?", t))?.n ?? 0;
      } catch (_) { counts[t] = 0; }
    }

    let lastCursor = null;
    try {
      const r = await db.get(
        "SELECT data, ts FROM events WHERE type='shadowm_cursor' ORDER BY id DESC LIMIT 1"
      );
      if (r) lastCursor = { ts: r.ts, ...(typeof r.data === "string" ? JSON.parse(r.data) : r.data) };
    } catch (_) {}

    let lastModeChange = null;
    try {
      const r = await db.get(
        "SELECT data, ts FROM events WHERE type='shadow_mode_change' ORDER BY id DESC LIMIT 1"
      );
      if (r) lastModeChange = { ts: r.ts, ...(typeof r.data === "string" ? JSON.parse(r.data) : r.data) };
    } catch (_) {}

    const smStats = await getShadowMStats();

    res.json({
      ok:             true,
      dbBackend:      USE_PG ? "postgresql" : "sqlite",
      persistence:    USE_PG,
      storage: {
        backend:    USE_PG ? "postgresql" : "sqlite",
        persistent: USE_PG,
        note: USE_PG
          ? "✓ PostgreSQL active — trading history, memory, snapshots & recovery persist across Railway deploys"
          : "⚠ SQLite (local dev only) — EPHEMERAL on Railway. Add a PostgreSQL service so DATABASE_URL is set.",
      },
      memoryIntegration: memoryIntegration.getStatus(),
      shadowMode:     getShadowMode(),
      eventCounts:    counts,
      shadowM:        smStats,
      lastCursor,
      lastModeChange,
      liveOpenTrades: Object.keys(live.openTrades),
      liveDailyTrades: live.dailyTrades,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── API: GET /api/memory-integration/status — Sprint 4 monitoring ─────────────
app.get("/api/memory-integration/status", (req, res) => {
  try {
    res.json({ ok: true, flagEnabled: SHADOW_OS_MEMORY_ENABLED, ...memoryIntegration.getStatus() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── SHADOW OS v2 — Sprint 5: Shadow LAB research (read-only, additive) ─────────
// All three endpoints are pure reads over the research tables and NEVER touch
// live trading. They are safe regardless of the flag — when research is OFF the
// tables simply reflect the last reconciled state; `researchEnabled` tells the
// caller whether the reconciler is actively populating them.

// GET /api/lab/expectancy?scope=ALL — live expectancy aggregates for a scope.
app.get("/api/lab/expectancy", async (req, res) => {
  try {
    const scope = (req.query.scope && String(req.query.scope)) || "ALL";
    const expectancy = await shadowLabResearch.getExpectancy(scope);
    res.json({ ok: true, researchEnabled: SHADOW_LAB_RESEARCH_ENABLED, expectancy });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/lab/research/summary — counts + ALL expectancy + per-engine behaviour.
app.get("/api/lab/research/summary", async (req, res) => {
  try {
    const summary = await shadowLabResearch.getResearchSummary();
    res.json({ ok: true, researchEnabled: SHADOW_LAB_RESEARCH_ENABLED, ...summary });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/lab/research/timeseries?scope=ALL&limit=500 — persisted expectancy series.
app.get("/api/lab/research/timeseries", async (req, res) => {
  try {
    const scope = (req.query.scope && String(req.query.scope)) || "ALL";
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 5000);
    const series = await shadowLabResearch.getTimeseries(scope, limit);
    res.json({ ok: true, researchEnabled: SHADOW_LAB_RESEARCH_ENABLED, scope, count: series.length, series });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── SHADOW OS v2 — Sprint 6: Knowledge Layer (read-only, additive) ─────────────
// Pure reads over the knowledge_* tables. Knowledge is DERIVED research — it
// NEVER feeds back into live/shadow/risk decisions. `knowledgeEnabled` reports
// whether the background builder is actively refreshing the artifacts.

// GET /api/knowledge/status — store statistics + last build + provenance.
app.get("/api/knowledge/status", async (req, res) => {
  try {
    const stats = await knowledge.getStatistics();
    res.json({ ok: true, knowledgeEnabled: KNOWLEDGE_LAYER_ENABLED, ...stats });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/knowledge/artifacts — the active knowledge set (metadata only).
app.get("/api/knowledge/artifacts", async (req, res) => {
  try {
    const artifacts = await knowledge.listArtifacts();
    res.json({ ok: true, knowledgeEnabled: KNOWLEDGE_LAYER_ENABLED, count: artifacts.length, artifacts });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/knowledge/artifacts/:domain/:artifact[?version=N|?history=1] — one artifact.
app.get("/api/knowledge/artifacts/:domain/:artifact", async (req, res) => {
  try {
    const { domain, artifact } = req.params;
    const opts = {};
    if (req.query.history) opts.history = true;
    else if (req.query.version) {
      const v = parseInt(req.query.version, 10);
      if (!Number.isInteger(v) || v < 1) {
        return res.status(400).json({ ok: false, knowledgeEnabled: KNOWLEDGE_LAYER_ENABLED, error: "invalid version" });
      }
      opts.version = v;
    }
    const result = await knowledge.getArtifact(domain, artifact, opts);
    if (result == null) {
      return res.status(404).json({ ok: false, knowledgeEnabled: KNOWLEDGE_LAYER_ENABLED, error: "not found" });
    }
    res.json({ ok: true, knowledgeEnabled: KNOWLEDGE_LAYER_ENABLED, domain, artifact, result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/knowledge/snapshots?limit=50 — recent manifest snapshots (newest first).
app.get("/api/knowledge/snapshots", async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 1000);
    const snapshots = await knowledge.listSnapshots(limit);
    res.json({ ok: true, knowledgeEnabled: KNOWLEDGE_LAYER_ENABLED, count: snapshots.length, snapshots });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/knowledge/export — full read-only bundle of the active knowledge set.
app.get("/api/knowledge/export", async (req, res) => {
  try {
    const bundle = await knowledge.exportAll();
    res.json({ ok: true, knowledgeEnabled: KNOWLEDGE_LAYER_ENABLED, ...bundle });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── SHADOW OS v2 — Selected Engine (read-only intelligence orchestration) ─────
// Pure aggregation over shadow_engine_evals + the Knowledge Layer. It NEVER
// trades and NEVER influences a live/shadow/risk decision. `selectedEnabled`
// reports whether the background refresh is running; the endpoints work either
// way (a GET /context builds a fresh DecisionContext on demand, read-only).

// GET /api/selected/status — discovered engines, knowledge domains, latest telemetry.
app.get("/api/selected/status", async (req, res) => {
  try {
    const status = await selectedEngine.getStatus();
    res.json({
      ok: true,
      selectedEnabled: SELECTED_ENGINE_ENABLED,
      ...status,
      diagnostics: {
        ...(status.diagnostics || {}),
        ...(await selectedCommunicationCounters()),
        ...dashboardLatestContextDiagnostics,
      },
    });
  } catch (err) {
    selectedDiagnosticLog({
      endpoint: "/api/selected/status",
      error: err.message || String(err),
      stack: err.stack || null,
    });
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/selected/engines — the auto-discovered engine plugin set (dynamic).
app.get("/api/selected/engines", async (req, res) => {
  try {
    const engines = await selectedEngine.listEngines();
    res.json({ ok: true, selectedEnabled: SELECTED_ENGINE_ENABLED, count: engines.length, engines });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/selected/context[?signalId=] — dashboard reads the newest in-memory
// ring-buffer context. An explicit signalId remains an on-demand database rebuild
// for legacy callers; the dashboard does not send signalId.
app.get("/api/selected/context", async (req, res) => {
  try {
    const signalId = req.query.signalId ? String(req.query.signalId) : undefined;
    const context = signalId
      ? await selectedEngine.buildDecisionContext({ signalId })
      : selectedEngine.getLatest();
    const source = signalId ? "database" : (context ? "ring_buffer" : null);
    dashboardLatestContextDiagnostics.Dashboard_latestContext_timestamp = context?.timestamp || null;
    dashboardLatestContextDiagnostics.Dashboard_latestContext_signalId =
      context?.liveSignal?.signalId || context?.setupId || null;
    dashboardLatestContextDiagnostics.Dashboard_latestContext_source = source;
    res.json({
      ok: true,
      selectedEnabled: SELECTED_ENGINE_ENABLED,
      context,
      source,
      diagnostics: {
        ...selectedEngine.getDiagnostics(),
        ...(await selectedCommunicationCounters()),
        ...dashboardLatestContextDiagnostics,
      },
    });
  } catch (err) {
    selectedDiagnosticLog({
      setupId: req.query.signalId ? String(req.query.signalId) : null,
      endpoint: "/api/selected/context",
      error: err.message || String(err),
      stack: err.stack || null,
    });
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/selected/contexts?limit=50 — recent DecisionContext summaries (newest first).
app.get("/api/selected/contexts", async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 1000);
    const contexts = selectedEngine.listContexts(limit);
    res.json({ ok: true, selectedEnabled: SELECTED_ENGINE_ENABLED, count: contexts.length, contexts });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/selected/context/:id — a previously built DecisionContext by id.
app.get("/api/selected/context/:id", async (req, res) => {
  try {
    const context = selectedEngine.getContext(req.params.id);
    if (context == null) {
      return res.status(404).json({ ok: false, selectedEnabled: SELECTED_ENGINE_ENABLED, error: "not found" });
    }
    res.json({ ok: true, selectedEnabled: SELECTED_ENGINE_ENABLED, context });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/selected/advisories?limit=50 — ADVISOR-only opinions attached to live
// trade opens (newest first). In-memory only — nothing here is persisted and
// nothing here ever influenced the trade. NEW additive endpoint; no existing
// endpoint is modified.
app.get("/api/selected/advisories", async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 1000);
    const advisories = selectedAdvisor.getAdvisories(limit);
    res.json({
      ok: true,
      advisorEnabled: SELECTED_ADVISOR_ENABLED,
      status: selectedAdvisor.getStatus(),
      count: advisories.length,
      advisories,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/cooperative/entry", express.json(), async (req, res) => {
  try {
    const selectedRuntimeOn = runtimeRegistry.getStatus("selected-engine")?.runtimeEnabled !== false;
    const advisorRuntimeOn = runtimeRegistry.getStatus("selected-advisor")?.runtimeEnabled !== false;
    const shadowAdvisory = req.body?.shadowAdvisory || null;
    const dMetaEntry = buildDMetaHandoff({
      suggestion: shadowAdvisory?.dMeta || null,
      handoffType: "entry",
      signal: req.body || {},
    });
    const controlledShadowOutputs = shadowAdvisory?.outputs
      ? Object.fromEntries(["A", "B", "C"]
        .filter((letter) => Object.prototype.hasOwnProperty.call(shadowAdvisory.outputs, letter))
        .map((letter) => [letter, shadowAdvisory.outputs[letter]]))
      : null;
    const shadowConsensus = controlledShadowOutputs
      ? {
        ...SelectedAdvisor.aggregateShadowOutputs(controlledShadowOutputs),
        signalId: shadowAdvisory.signalId || null,
      }
      : null;
    let selectedAdvisorContext = null;
    const result = SELECTED_ENGINE_ENABLED && selectedRuntimeOn && COOP_ENTRY_ENABLED
      ? await selectedEngine.evaluateEntry(req.body || {})
      : { decision: "ABSTAIN", contextId: null, explanation: "cooperation disabled" };

    if (SELECTED_ENGINE_ENABLED && selectedRuntimeOn && COOP_ENTRY_ENABLED &&
        advisorRuntimeOn && shadowAdvisory) {
      const handoff = await selectedAdvisor.receiveEntryContext({
        signal: req.body || {},
        shadowAdvisory,
        selectedResult: result,
      });
      if (handoff.accepted) {
        selectedAdvisorContext = handoff;
        const lifecycleWrites = SelectedAdvisor.buildEntryLifecycleEvents({
          handoff,
          signal: req.body || {},
          shadowAdvisory,
        }).map((event) => logEvent(event));
        void Promise.all(lifecycleWrites.map((write) => Promise.resolve(write).catch(() => false)));
      }
    }
    const policy = cooperativeManager.entryPolicy(result, {
      highConfidence: COOP_ENTRY_HIGH_CONFIDENCE,
    });
    const capitalGate = cooperativeManager.capitalGate({
      liveEvidence: {
        signalId: req.body?.signalId || req.body?.signal_id || null,
        symbol: req.body?.symbol || null,
        side: req.body?.side || null,
        spread: req.body?.spread ?? null,
        atrPips: req.body?.atrPips ?? req.body?.atr_pips ?? null,
      },
      shadowConsensus,
      shadowSignalId: shadowAdvisory?.signalId || null,
      shadowConfidence: result.shadowConfidence ||
        CooperativeManager.aggregateShadowConfidence(controlledShadowOutputs || {}),
      selectedEngineDecision: result.decision,
      selectedEngineConfidence: result.confidenceTier ?? result.confidenceScore,
      knowledgeEvidence: result.knowledgeEvidence || null,
    });
    const blocked = capitalGate.decision === "BLOCK";
    logEvent({
      type: "cooperative_entry_decision",
      signalId: req.body?.signalId || null,
      symbol: req.body?.symbol || null,
      side: req.body?.side || null,
      selectedDecision: policy.decision,
      policyAction: policy.action,
      blocked,
      confidenceScore: policy.confidenceScore,
      confidenceTier: policy.confidenceTier,
      contextId: result.contextId || null,
      explanation: result.explanation || null,
      expectancy: result.expectancy || null,
      riskAssessment: result.riskAssessment || null,
      selectedAdvisorAccepted: !!selectedAdvisorContext,
      shadow_consensus: shadowConsensus,
      shadow_confidence: result.shadowConfidence ||
        CooperativeManager.aggregateShadowConfidence(controlledShadowOutputs || {}),
      selected_engine_decision: result.decision || "ABSTAIN",
      selected_engine_confidence: {
        tier: result.confidenceTier || null,
        score: result.confidenceScore ?? null,
      },
      knowledge_evidence: result.knowledgeEvidence || { available: false, matchCount: 0 },
      capital_gate_decision: capitalGate.decision,
      capital_gate_reason: capitalGate.reason,
      live_final_decision: null,
    });
    res.json({
      ok: true,
      decision: policy.decision,
      policyAction: policy.action,
      blocked,
      executionAllowed: capitalGate.decision === "ALLOW",
      contextId: result.contextId || null,
      confidenceScore: policy.confidenceScore,
      confidenceTier: policy.confidenceTier,
      explanation: result.explanation || null,
      evidence: result.evidence || null,
      expectancy: result.expectancy || null,
      riskAssessment: result.riskAssessment || null,
      shadowConsensus,
      shadowConfidence: result.shadowConfidence ||
        CooperativeManager.aggregateShadowConfidence(controlledShadowOutputs || {}),
      selectedEngineDecision: result.decision || "ABSTAIN",
      selectedEngineConfidence: {
        tier: result.confidenceTier || null,
        score: result.confidenceScore ?? null,
      },
      knowledgeEvidence: result.knowledgeEvidence || { available: false, matchCount: 0 },
      capitalGateDecision: capitalGate.decision,
      capitalGateReason: capitalGate.reason,
      selectedAdvisorContext,
      dMetaEntry: dMetaEntry
        ? { ...dMetaEntry, knowledgeEvidence: result.knowledgeEvidence || null }
        : null,
    });
  } catch (error) {
    selectedDiagnosticLog({
      signalId: req.body?.signalId || req.body?.signal_id || null,
      setupId: req.body?.setupId || req.body?.fingerprint || null,
      endpoint: "/api/cooperative/entry",
      error: error.message || String(error),
      stack: error.stack || null,
    });
    res.json({
      ok: true,
      decision: "ABSTAIN",
      policyAction: "ADVISORY",
      blocked: false,
      executionAllowed: false,
      capitalGateDecision: "ABSTAIN",
      capitalGateReason: "cooperative_entry_failure",
      contextId: null,
      selectedEngineDecision: "ABSTAIN",
      selectedEngineConfidence: { tier: null, score: null },
      shadowConsensus: null,
      shadowConfidence: null,
      knowledgeEvidence: { available: false, matchCount: 0 },
      dMetaEntry: null,
    });
  }
});

// ── Selected Engine signal notify (triggered by Live Bot per signal_detected) ─
// The Live Bot calls this fire-and-forget after every signal_detected so the
// Selected Engine ring stays current even when no candidate ever reaches the gate.
// Responds immediately so the bot's hot path is never delayed. NEVER influences
// any trading decision.
app.post("/api/cooperative/signal", express.json(), async (req, res) => {
  const signalId = req.body?.signalId || req.body?.signal_id || null;
  const setupId = req.body?.setupId || req.body?.fingerprint || null;
  const shadowAdvisory = req.body?.shadowAdvisory || null;
  const signalDiagnostic = {
    signalId,
    setupId,
    endpoint: "/api/cooperative/signal",
  };
  logEvent({
    type: "selected_diagnostic",
    diagnostic: "cooperativeSignal_sent",
    ...signalDiagnostic,
    timestamp: new Date().toISOString(),
  });
  try {
    let selectedAdvisorContext = null;
    const selectedRuntimeOn = runtimeRegistry.getStatus("selected-engine")?.runtimeEnabled !== false;
    const advisorRuntimeOn = runtimeRegistry.getStatus("selected-advisor")?.runtimeEnabled !== false;
    if (shadowAdvisory && SELECTED_ENGINE_ENABLED && selectedRuntimeOn &&
        COOP_ENTRY_ENABLED && advisorRuntimeOn) {
      const selectedResult = await selectedEngine.evaluateEntry(req.body || {});
      const handoff = await selectedAdvisor.receiveEntryContext({
        signal: req.body || {},
        shadowAdvisory,
        selectedResult,
      });
      if (handoff.accepted) {
        selectedAdvisorContext = handoff;
        const lifecycleWrites = SelectedAdvisor.buildEntryLifecycleEvents({
          handoff,
          signal: req.body || {},
          shadowAdvisory,
        }).map((event) => logEvent(event));
        void Promise.all(lifecycleWrites.map((write) => Promise.resolve(write).catch(() => false)));
      }
    }
    res.status(200).json({ ok: true, selectedAdvisorContext });
    logEvent({
      type: "selected_diagnostic",
      diagnostic: "cooperativeSignal_success",
      ...signalDiagnostic,
      httpStatus: 200,
      selectedAdvisorAccepted: !!selectedAdvisorContext,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logEvent({
      type: "selected_diagnostic",
      diagnostic: "cooperativeSignal_failed",
      ...signalDiagnostic,
      httpStatus: error?.statusCode || null,
      error: error?.message || String(error),
      stack: error?.stack || null,
      timestamp: new Date().toISOString(),
    });
    selectedDiagnosticLog({
      ...signalDiagnostic,
      httpStatus: error?.statusCode || null,
      error: error?.message || String(error),
      stack: error?.stack || null,
    });
  }
  if (!SELECTED_ENGINE_ENABLED || runtimeRegistry.getStatus("selected-engine")?.runtimeEnabled === false) return;
  // Build a fresh DecisionContext from this live signal — fire-and-forget.
  // The manager reads only evaluations matching this signalId; if LAB has not
  // recorded them yet, the context remains incomplete rather than mixing rows
  // from another signal.
  selectedEngine.buildDecisionContext({
    signal: {
      signal_id: signalId,
      symbol:     req.body?.symbol   || null,
      created_at: req.body?.createdAt || req.body?.created_at || req.body?.sourceTs || new Date().toISOString(),
    },
    // ShadowLab persists the A/B/C/D rows asynchronously. Selected Engine
    // retries this exact signalId without borrowing another signal's rows.
    refreshEvaluations: true,
  }).catch((error) => {
    selectedDiagnosticLog({
      signalId,
      setupId,
      endpoint: "/api/cooperative/signal",
      error: error.message || String(error),
      stack: error.stack || null,
    });
  }); // best-effort — failure is visible but has no control-flow effect
});

// ── Shadow D Meta helper — best-effort DB lookup of stored A/B/C evals ────────
// Called from /api/cooperative/advisory to enrich position analysis.
// Uses LIKE on event data — DB-agnostic, no JSON operators needed.
// Returns empty objects on any failure so D meta degrades gracefully.
async function _fetchStoredEvals(signalId) {
  if (!signalId) return { engineA: {}, engineB: {}, engineC: {} };
  try {
    const pattern = `%"signalId":"${signalId}"%`;
    const [rA, rB, rC] = await Promise.all([
      db.get("SELECT data FROM events WHERE type=? AND data LIKE ? ORDER BY id DESC LIMIT 1", "lab_shadow_a", pattern).catch(() => null),
      db.get("SELECT data FROM events WHERE type=? AND data LIKE ? ORDER BY id DESC LIMIT 1", "lab_shadow_b", pattern).catch(() => null),
      db.get("SELECT data FROM events WHERE type=? AND data LIKE ? ORDER BY id DESC LIMIT 1", "lab_shadow_c", pattern).catch(() => null),
    ]);
    const parse = r => {
      if (!r?.data) return {};
      try { return typeof r.data === "string" ? JSON.parse(r.data) : r.data; } catch (_) { return {}; }
    };
    return { engineA: parse(rA), engineB: parse(rB), engineC: parse(rC) };
  } catch (_) {
    return { engineA: {}, engineB: {}, engineC: {} };
  }
}

app.post("/api/cooperative/advisory", express.json(), async (req, res) => {
  try {
    if (runtimeRegistry.getStatus("shadow-m")?.runtimeEnabled === false) {
      return res.json({
        ok: true,
        action: "HOLD",
        advisoryOnly: true,
        evidence: { tracked: false, reason: "shadow_m_runtime_off" },
        dMeta: null,
      });
    }
    const shadow = await shadowM.getAdvisory(req.body || {});

    // ── Shadow D Meta: post-entry position analysis ────────────────────────
    // Best-effort DB lookup for stored A/B/C evaluations tied to this trade.
    // Advisory only — dMetaPosition NEVER changes finalAction or blocks Live Bot.
    const _dSignalId = req.body?.signalId || req.body?.signal_id || null;
    let dMetaPosition = null;
    if (SHADOW_D_META_ENABLED) {
      try {
        const _storedEvals = await _fetchStoredEvals(_dSignalId);
        dMetaPosition = ShadowDMetaManager.analyzeAndLogPosition({
          signal: {
            signalId: _dSignalId,
            symbol:   req.body?.symbol  || null,
            session:  req.body?.session || null,
            side:     req.body?.side    || null,
          },
          engineA:  _storedEvals.engineA,
          engineB:  _storedEvals.engineB,
          engineC:  _storedEvals.engineC,
          shadowM:  shadow,
          position: {
            tradeId:     req.body?.tradeId     || null,
            pips:        typeof req.body?.pips        === "number" ? req.body.pips        : 0,
            mfe:         typeof req.body?.mfe         === "number" ? req.body.mfe         : 0,
            mae:         typeof req.body?.mae         === "number" ? req.body.mae         : 0,
            minutesOpen: typeof req.body?.minutesOpen === "number" ? req.body.minutesOpen : 0,
            liveAction:  String(req.body?.liveAction || "HOLD"),
          },
        });
      } catch (_dErr) {
        // D meta failure never affects the main cooperative advisory response
        dMetaPosition = null;
      }
    }

    const dMetaPositionHandoff = buildDMetaHandoff({
      suggestion: dMetaPosition,
      handoffType: "position",
      signal: {
        signalId: _dSignalId,
        symbol: req.body?.symbol || null,
        side: req.body?.side || null,
        session: req.body?.session || null,
      },
      position: req.body || {},
    });
    if (dMetaPositionHandoff) {
      logEvent({
        type: "d_meta_position_handoff",
        signalId: _dSignalId,
        tradeId: req.body?.tradeId || null,
        symbol: req.body?.symbol || null,
        action: dMetaPositionHandoff.action || null,
        suggestion: dMetaPositionHandoff,
        advisoryOnly: true,
        authoritativeLayer: "live_bot",
      });
    }

    const policy = cooperativeManager.managementPolicy(shadow);
    // Use the actual Live Exit Engine action passed by the bot, not a hardcoded placeholder.
    const liveAction = String(req.body?.liveAction || "HOLD");
    const finalAction = cooperativeManager.decideManagement(liveAction, policy.action);
    logEvent({
      type: "cooperative_decision",
      timestamp: new Date().toISOString(),
      tradeId: req.body?.tradeId || null,
      liveAction,              // actual Live Exit Engine intent this tick
      shadowAction: shadow.action,
      finalAction,
      advisoryOnly: true,
      evidence: shadow.evidence || {},
      dMetaAction: dMetaPosition?.action || null,   // telemetry only
    });
    res.json({
      ok: true,
      action: finalAction,
      advisoryOnly: true,
      evidence: shadow.evidence || {},
      dMeta: dMetaPositionHandoff,   // advisory-only position suggestion from D Meta
      dMetaPosition: dMetaPositionHandoff,
    });
  } catch (error) {
    selectedDiagnosticLog({
      signalId: req.body?.signalId || req.body?.signal_id || null,
      setupId: req.body?.setupId || req.body?.fingerprint || null,
      endpoint: "/api/cooperative/advisory",
      error: error.message || String(error),
      stack: error.stack || null,
    });
    res.json({ ok: true, action: "HOLD", advisoryOnly: true, evidence: { failSafe: true }, dMeta: null, dMetaPosition: null });
  }
});

// ── GET /api/shadow-d/status — Shadow D Meta runtime status + recent decisions ─
app.get("/api/shadow-d/status", async (req, res) => {
  try {
    const [entryRow, posRow, latestEntry, latestPos] = await Promise.all([
      db.get("SELECT COUNT(*) AS n FROM events WHERE type='lab_shadow_d_meta_entry'").catch(() => null),
      db.get("SELECT COUNT(*) AS n FROM events WHERE type='lab_shadow_d_meta_position'").catch(() => null),
      db.get("SELECT data FROM events WHERE type='lab_shadow_d_meta_entry'   ORDER BY id DESC LIMIT 1").catch(() => null),
      db.get("SELECT data FROM events WHERE type='lab_shadow_d_meta_position' ORDER BY id DESC LIMIT 1").catch(() => null),
    ]);
    const parseData = r => {
      if (!r?.data) return null;
      try { return typeof r.data === "string" ? JSON.parse(r.data) : r.data; } catch (_) { return null; }
    };
    res.json({
      ok:              true,
      enabled:         SHADOW_D_META_ENABLED,
      schemaVersion:   ShadowDMetaManager.SCHEMA_VERSION,
      strategies:      Object.keys(ShadowDMetaManager.STRATEGY_KNOWLEDGE),
      entryActions:    ShadowDMetaManager.ENTRY_ACTIONS,
      positionActions: ShadowDMetaManager.POSITION_ACTIONS,
      entry: {
        count: Number(entryRow?.n ?? 0),
        last:  parseData(latestEntry),
      },
      position: {
        count: Number(posRow?.n ?? 0),
        last:  parseData(latestPos),
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── SHADOW OS v2 — Sprint 4: graceful shutdown ────────────────────────────────
// Railway sends SIGTERM on redeploy. Pre-Sprint-4 the process died instantly
// (safe — event replay rebuilds state); with the memory flag ON we now flush
// pending memory + take a final snapshot, under a HARD 5s exit deadline so a
// redeploy can never hang. With SHADOW_OS_MEMORY=off no handlers are added and
// the pre-Sprint-4 instant-death behavior is fully preserved.
let _shutdownStarted = false;
async function gracefulExit(signal) {
  if (_shutdownStarted) return;
  _shutdownStarted     = true;
  _serverShuttingDown  = true;
  console.log(`[SERVER] ${signal} received — graceful shutdown (hard exit deadline 5s)`);
  const hardExit = setTimeout(() => process.exit(0), 5000);
  if (typeof hardExit.unref === "function") hardExit.unref();
  try {
    if (_botProc) { try { _botProc.kill("SIGTERM"); } catch (_) {} }
    try { selectedEngine.stop(); } catch (_) {} // read-only, unref'd — stop for symmetry
    try { selectedAdvisor.stop(); } catch (_) {} // advisor-only, unref'd timers — stop for symmetry
    try { await runtimeRegistry.stopAll(); } catch (_) {}
    await memoryIntegration.gracefulShutdown({ timeoutMs: 4000, reason: signal });
  } catch (err) {
    console.error("[SERVER] Graceful shutdown error:", err.message);
  } finally {
    process.exit(0);
  }
}
if (SHADOW_OS_MEMORY_ENABLED) {
  process.on("SIGTERM", () => gracefulExit("SIGTERM"));
  process.on("SIGINT",  () => gracefulExit("SIGINT"));
}

// ── root → dashboard ──────────────────────────────────────────────────────────
app.get("/", async (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ── FOREX AI ALERT — authenticated alert intake + retained history ────────────
// This channel only records and delivers notifications. It has no trading hooks.
app.post("/api/alerts", async (req, res) => {
  if (!requireAlertToken(req, res)) return;
  try {
    const result = await alertService.sendAlert(req.body);
    res.status(result.stored ? 202 : 503).json(result);
  } catch (error) {
    const status = error.code === "INVALID_ALERT" ? 400 : 500;
    res.status(status).json({ ok: false, error: error.message || "Alert processing failed" });
  }
});

app.get("/api/alerts", async (req, res) => {
  if (!requireAlertToken(req, res)) return;
  try {
    const requested = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requested) ? Math.max(1, Math.min(100, requested)) : 50;
    const [alertRows, deliveryRows] = await Promise.all([
      db.all("SELECT id, ts, data FROM events WHERE type=? ORDER BY id DESC LIMIT ?", "ai_alert", limit),
      db.all("SELECT data FROM events WHERE type=? ORDER BY id DESC LIMIT ?", "ai_alert_delivery", limit * 3),
    ]);
    const deliveries = new Map();
    for (const row of deliveryRows || []) {
      try {
        const data = typeof row.data === "string" ? JSON.parse(row.data) : row.data;
        if (data?.alertId && !deliveries.has(data.alertId)) deliveries.set(data.alertId, data);
      } catch (_) {}
    }
    const alerts = (alertRows || []).map(row => {
      let data = {};
      try { data = typeof row.data === "string" ? JSON.parse(row.data) : (row.data || {}); } catch (_) {}
      const delivery = data.alertId ? deliveries.get(data.alertId) : null;
      return {
        id: row.id,
        timestamp: row.ts,
        ...data,
        delivery: delivery ? {
          delivered: delivery.delivered === true,
          reason: delivery.reason || null,
          error: delivery.error || null,
          timestamp: delivery.timestamp || null,
        } : { delivered: false, reason: "delivery_status_unknown" },
      };
    });
    res.json({ ok: true, count: alerts.length, alerts });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message || "Alert history unavailable" });
  }
});

// ── API: GET /api/telemetry/health — Sprint 7.2 completeness counters ─────────
// ALWAYS registered (flag-independent, purely additive, read-only).
// expected  = captured + currently-known-missing (OANDA closes past baseline that
//             have no trade_close event yet — inside grace or awaiting retry)
// captured  = all trade_close events (native software exits + synthetic reconciler)
// missing   = snapshot of closes known to exist at OANDA with no event yet
// completeness% = captured / expected. DB pairing block works even with the
// reconciler off or OANDA creds absent (estimate from opens/closes/live-open).
app.get("/api/telemetry/health", async (req, res) => {
  try {
    const date   = req.query.date ? parseDate(req.query.date) : undefined;
    const closes = await queryEvents({ type: "trade_close", date, limit: 5000 });
    const opens  = await queryEvents({ type: "trade_open",  date, limit: 5000 });

    const synthetic = closes.filter(c => c.data && c.data.captureMethod === "oanda_reconciler");
    const native    = closes.length - synthetic.length;

    const syntheticByReason = {};
    for (const s of synthetic) {
      const r = (s.data && s.data.reason) || "UNKNOWN";
      syntheticByReason[r] = (syntheticByReason[r] || 0) + 1;
    }

    const rStats = telemetryReconciler.getStats();
    // Missing snapshot: closes OANDA reports but no event exists yet — inside
    // the grace window OR failed reconciliation awaiting retry next poll.
    const missing  = (rStats.pendingWithinGrace || 0) + (rStats.pendingRetry || 0);
    const captured = closes.length;
    const expected = captured + missing;
    // HONEST completeness: a dormant reconciler (flag off / OANDA creds absent)
    // cannot see missed closes — report null (UNKNOWN), never a fake 100%.
    const dormant = !TELEMETRY_RECONCILER_ENABLED || !rStats.credsPresent;
    const completeness = dormant ? null : (expected > 0
      ? parseFloat(((captured / expected) * 100).toFixed(2))
      : 100);

    // DB-only pairing estimate (works without OANDA): opens that have neither a
    // close event nor a currently-open live position are unaccounted for.
    const liveOpenNow = Object.keys(live.openTrades || {}).length;
    const unaccountedOpens = Math.max(0, opens.length - closes.length - liveOpenNow);

    res.json({
      generated: new Date().toISOString(),
      window:    date || "all",
      expected_trade_closes:      expected,
      captured_trade_closes:      captured,
      missing_trade_closes:       missing,
      telemetry_completeness_pct: completeness,
      breakdown: { native, synthetic: synthetic.length, syntheticByReason },
      dbPairing: {
        tradeOpens:       opens.length,
        tradeCloses:      closes.length,
        liveOpenNow,
        unaccountedOpens,
        note: "unaccountedOpens>0 with reconciler ON usually means pre-Sprint-7.2 history (baseline pins reconciliation scope to deployment time)",
      },
      reconciler: { flagEnabled: TELEMETRY_RECONCILER_ENABLED, ...rStats },
    });
  } catch (err) {
    // Express 4 async-handler gotcha — NEVER let this endpoint reject
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── SPRINT 9: MODULE STATUS — one status card per module (no hidden modules) ──
// READ-ONLY registry endpoint for the dashboard MODUŁY tab. Always registered.
// Every count/getter inside build() is individually guarded — a missing table
// or failing manager getter degrades to null/0, this endpoint never rejects.
app.get("/api/modules/status", async (req, res) => {
  try {
    res.json(await moduleStatus.build());
  } catch (err) {
    // Express 4 async-handler gotcha — NEVER let this endpoint reject
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Runtime ON/OFF control. Every mutation goes through the registry so a
// protected execution surface cannot be accidentally disabled.
app.post("/api/modules/:id/runtime", express.json(), async (req, res) => {
  const requested = req.body && req.body.enabled;
  if (typeof requested !== "boolean") {
    return res.status(400).json({ ok: false, error: "enabled must be boolean" });
  }
  try {
    const state = await runtimeRegistry.setEnabled(req.params.id, requested);
    res.json({ ok: true, module: state, registry: await moduleStatus.build() });
  } catch (error) {
    const status = error.code === "UNKNOWN_MODULE" ? 404 :
      error.code === "PROTECTED_MODULE" ? 409 : 500;
    res.status(status).json({ ok: false, error: error.message, code: error.code || "RUNTIME_TOGGLE_FAILED" });
  }
});

// ── start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`[SERVER] API on :${PORT}  DB: ${DB_PATH}`);
  shadowLab.start();
  runtimeRegistry.startInitial()
    .then(() => startBot())
    .catch(err => console.error("[SERVER] runtime module startup:", err.message));
});
