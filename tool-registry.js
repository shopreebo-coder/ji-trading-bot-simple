"use strict";
const { buildLiveSnapshot } = require("../integrations/live-telemetry-adapter");
const { analyzePosition } = require("../intelligence/position-intelligence");
const { buildTradeLifecycles } = require("../intelligence/trade-lifecycle");
const { buildExitAssessment } = require("../intelligence/exit-intelligence");
const { assessRisk } = require("../intelligence/risk-intelligence");
const { analyzeMarket } = require("../intelligence/market-intelligence");
const { summarizeClosedTrades, groupPerformanceBySymbol } = require("../intelligence/trade-performance");
const { analyzeTradePatterns } = require("../intelligence/trade-learning");
const { reconstructTradeExperiences } = require("../intelligence/trade-experience");

const TOOL_DEFINITIONS = Object.freeze([
  { type: "function", function: { name: "inspect_engine_project", description: "Inspect allowlisted project source and configuration files for architecture, dependencies, telemetry and AI CORE integration. Read-only; no shell, arbitrary paths, edits, Git or deployment.", parameters: { type: "object", properties: { areas: { type: "array", items: { type: "string", enum: ["architecture", "dependencies", "telemetry", "ai_core"] }, minItems: 1, maxItems: 4 } }, additionalProperties: false } } },
  { type: "function", function: { name: "read_forex_engine_events", description: "Read a bounded sample of allowlisted FOREX ENGINE PRO telemetry events from its existing database. Read-only; never accesses OANDA or changes Live.", parameters: { type: "object", properties: { types: { type: "array", items: { type: "string", enum: ["trade_open", "trade_close", "trade_forensics", "trade_state_snapshot", "break_even", "mfe_floor_set", "time_exit_telemetry", "cooperative_exit_processed", "trade_open_confirmed", "trade_close_confirmed"] }, minItems: 1, maxItems: 10 }, limit: { type: "integer", minimum: 1, maximum: 200 } }, additionalProperties: false } } },
  { type: "function", function: { name: "sync_live_experience", description: "Read new allowlisted FOREX ENGINE PRO trade events and persist deduplicated, curated facts into AI CORE memory. Writes only AI CORE memory; never modifies engine data or trading.", parameters: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 200 } }, additionalProperties: false } } },
  { type: "function", function: { name: "analyze_trade_performance", description: "Calculate descriptive statistics from persisted actual trade_close results. Uses realized profit pips only; excludes synthetic closes by default. Not evidence of future edge and never executes.", parameters: { type: "object", properties: { symbol: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 5000 }, includeSynthetic: { type: "boolean" }, groupBySymbol: { type: "boolean" } }, additionalProperties: false } } },
  { type: "function", function: { name: "analyze_trade_patterns", description: "Compare realized outcomes across symbol, session and trade side using persisted Live close events. Small samples are explicitly marked insufficient; descriptive only, no strategy changes.", parameters: { type: "object", properties: { symbol: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 5000 }, minSample: { type: "integer", minimum: 5, maximum: 100 } }, additionalProperties: false } } },
  { type: "function", function: { name: "reconstruct_trade_experiences", description: "Correlate open, forensic and close facts only by stable trade/signal identifiers. Flags ambiguous groups; realized result comes only from trade_close.", parameters: { type: "object", properties: { eventRows: { type: "array", items: { type: "object" } } }, required: ["eventRows"], additionalProperties: false } } },
  { type: "function", function: { name: "retrieve_memory", description: "Retrieve recent persisted FOREX AI CORE observations. Read-only; use to ground analysis in recorded experience.", parameters: { type: "object", properties: { kind: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false } } },
  { type: "function", function: { name: "analyze_market", description: "Describe supplied market facts and data completeness. Does not forecast or execute.", parameters: { type: "object", properties: { snapshot: { type: "object" } }, required: ["snapshot"], additionalProperties: false } } },
  { type: "function", function: { name: "summarize_live_telemetry", description: "Summarize supplied FOREX ENGINE PRO live-state data. Read-only dashboard telemetry, not broker-authoritative state.", parameters: { type: "object", properties: { live: { type: "object" } }, required: ["live"], additionalProperties: false } } },
  { type: "function", function: { name: "analyze_position", description: "Analyze a supplied position descriptively. Missing fields remain missing; no trade action is produced.", parameters: { type: "object", properties: { position: { type: "object" } }, required: ["position"], additionalProperties: false } } },
  { type: "function", function: { name: "reconstruct_trade_lifecycles", description: "Reconstruct lifecycles from event rows supplied in the current context. Ambiguous events are not guessed together.", parameters: { type: "object", properties: { eventRows: { type: "array", items: { type: "object" } } }, required: ["eventRows"], additionalProperties: false } } },
  { type: "function", function: { name: "assess_exit_context", description: "Create a non-executable advisory assessment from a supplied position snapshot. Not a prediction or order.", parameters: { type: "object", properties: { snapshot: { type: "object" } }, required: ["snapshot"], additionalProperties: false } } },
  { type: "function", function: { name: "assess_portfolio_risk", description: "Check a proposed action against supplied portfolio facts and policy. Missing data must not be treated as zero risk.", parameters: { type: "object", properties: { proposal: { type: "object" }, portfolio: { type: "object" }, policy: { type: "object" } }, required: ["proposal", "portfolio", "policy"], additionalProperties: false } } }
]);
function createToolRegistry({ store = null, engineReader = null, experienceIngestor = null, projectReader = null } = {}) {
  const handlers = {
    inspect_engine_project: async ({ areas = ["architecture", "dependencies", "telemetry", "ai_core"] }) => {
      if (!projectReader || typeof projectReader.inspect !== "function") throw new Error("project_reader_unavailable");
      return projectReader.inspect({ areas });
    },
    read_forex_engine_events: async ({ types = ['trade_open', 'trade_close', 'trade_forensics'], limit = 100 }) => {
      if (!engineReader || typeof engineReader.readEvents !== 'function') throw new Error('engine_telemetry_reader_unavailable');
      const events = await engineReader.readEvents({ types, limit });
      return { events, count: events.length, source: 'forex_engine_events_database', readOnly: true, executionAllowed: false };
    },
    sync_live_experience: async ({ limit = 200 }) => { if (!experienceIngestor) throw new Error("experience_ingestor_unavailable"); return experienceIngestor.sync({ limit }); },
    analyze_trade_performance: async ({ symbol = null, limit = 1000, includeSynthetic = false, groupBySymbol = false }) => {
      if (!store || typeof store.getTradeExperiencesForAnalysis !== "function") throw new Error("trade_experience_analysis_unavailable");
      const events = await store.getTradeExperiencesForAnalysis({ symbol, limit });
      return groupBySymbol ? { groups: groupPerformanceBySymbol(events, { includeSynthetic }), sourceCount: events.length, source: "ai_core_persisted_live_experiences", readOnly: true, executionAllowed: false } : { ...summarizeClosedTrades(events, { includeSynthetic }), sourceCount: events.length, source: "ai_core_persisted_live_experiences", readOnly: true };
    },
    analyze_trade_patterns: async ({ symbol = null, limit = 2000, minSample = 20 }) => {
      if (!store || typeof store.getTradeExperiencesForAnalysis !== "function") throw new Error("trade_experience_analysis_unavailable");
      const events = await store.getTradeExperiencesForAnalysis({ symbol, limit });
      return { ...analyzeTradePatterns(events, { minSample }), sourceCount: events.length, readOnly: true };
    },
    retrieve_memory: async ({ kind = null, limit = 20 }) => { if (!store || typeof store.getRecentObservations !== "function") throw new Error("memory_store_unavailable"); const observations = await store.getRecentObservations({ kind, limit }); const tradeExperiences = typeof store.getRecentTradeExperiences === "function" ? await store.getRecentTradeExperiences({ limit }) : []; return { observations, tradeExperiences }; },
    analyze_market: ({ snapshot }) => analyzeMarket(snapshot),
    summarize_live_telemetry: ({ live }) => buildLiveSnapshot(live),
    analyze_position: ({ position }) => analyzePosition(position),
    reconstruct_trade_lifecycles: ({ eventRows }) => buildTradeLifecycles(eventRows),
    reconstruct_trade_experiences: ({ eventRows }) => reconstructTradeExperiences(eventRows),
    assess_exit_context: ({ snapshot }) => buildExitAssessment(snapshot),
    assess_portfolio_risk: ({ proposal, portfolio, policy }) => assessRisk({ proposal, portfolio, policy })
  };
  return { definitions: TOOL_DEFINITIONS, names: Object.keys(handlers), async invoke(name, args) {
    if (!Object.prototype.hasOwnProperty.call(handlers, name)) throw new Error("tool_not_allowlisted");
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("invalid_tool_arguments");
    return handlers[name](args);
  } };
}
module.exports = { createToolRegistry, TOOL_DEFINITIONS };
