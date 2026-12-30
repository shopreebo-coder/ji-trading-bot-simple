"use strict";
const test = require("node:test"); const assert = require("node:assert/strict");
const { sanitizeMarketSnapshot, sanitizePosition } = require("../core/validation");
const { buildDecision } = require("../core/decision-engine");
const { assessRisk } = require("../intelligence/risk-intelligence");
const { analyzePosition } = require("../intelligence/position-intelligence");
const { ApprovalGate } = require("../authorization/approval-gate");
const market = { symbol: "EUR_USD", bid: 1.08, ask: 1.0801, timeframe: "M5" };
test("valid market snapshot is normalized and excludes unknown fields", () => { const s = sanitizeMarketSnapshot({ ...market, apiKey: "secret" }); assert.equal(s.symbol, "EUR_USD"); assert.equal("apiKey" in s, false); });
test("invalid crossed market quotes are rejected", () => { assert.throws(() => sanitizeMarketSnapshot({ ...market, bid: 1.081, ask: 1.08 }), /invalid_market_quotes/); });
test("position side and numeric fields are validated", () => { assert.equal(sanitizePosition({ tradeId: "t1", symbol: "EUR_USD", side: "buy", units: 100, unrealizedPnl: 2, minutesOpen: 5 }).side, "BUY"); assert.throws(() => sanitizePosition({ tradeId: "t1", symbol: "EUR_USD", side: "BUY", units: "100", unrealizedPnl: 2, minutesOpen: 5 }), /invalid_units/); });
test("risk policy rejects excessive proposed risk", () => { const r = assessRisk({ proposal: { action: "OPEN_POSITION", riskPercent: 2 }, policy: { maxProposedRiskPercent: 1 } }); assert.equal(r.allowedForApproval, false); });
test("decision is recommendation only and never executable", () => { const d = buildDecision({ analysis: { action: "CLOSE_POSITION", rationale: "Momentum weakened" }, market: sanitizeMarketSnapshot(market), position: { tradeId: "t1", symbol: "EUR_USD", side: "BUY", units: 100, unrealizedPnl: 0, minutesOpen: 1 } }); assert.equal(d.requiresHumanApproval, true); assert.equal(d.executable, false); });
test("unsupported model action is rejected", () => { assert.throws(() => buildDecision({ analysis: { action: "WIRE_TRANSFER", rationale: "x" }, market: sanitizeMarketSnapshot(market) }), /unsupported_action/); });
test("position analysis preserves MFE/MAE context", () => { const p = sanitizePosition({ tradeId: "t1", symbol: "EUR_USD", side: "BUY", units: 100, unrealizedPnl: 3, mfe: 8, mae: -2, minutesOpen: 10 }); const a = analyzePosition(p, sanitizeMarketSnapshot(market)); assert.equal(a.facts.mfePips, 8); assert.equal(a.facts.maePips, -2); });
test("approval resolution records approval but never executes", async () => { const rows = new Map(); const store = { async saveApproval(r) { rows.set(r.requestId, r); }, async getApproval(id) { return rows.get(id); }, async updateApproval(id, status) { rows.get(id).status = status; } }; const gate = new ApprovalGate({ store }); const d = { decisionId: "d1", action: "CLOSE_POSITION", risk: { allowedForApproval: true } }; const req = await gate.request(d, { tradeId: "t1" }); const result = await gate.resolve(req.requestId, true); assert.equal(result.status, "APPROVED"); assert.equal(result.executionTriggered, false); });
test("expired approval cannot be accepted", async () => { const rows = new Map(); const store = { async saveApproval(r) { rows.set(r.requestId, r); }, async getApproval(id) { return rows.get(id); }, async updateApproval(id, status) { rows.get(id).status = status; } }; const gate = new ApprovalGate({ store, maxAgeSeconds: -1 }); const req = await gate.request({ decisionId: "d1", action: "MOVE_STOP_LOSS", risk: { allowedForApproval: true } }); await assert.rejects(() => gate.resolve(req.requestId, true), /approval_expired/); });
test("risk policy refuses to approve a new entry when open-position count is unknown", () => { const r = assessRisk({ proposal: { action: "OPEN_POSITION", riskPercent: 0.5 }, portfolio: {}, policy: { maxProposedRiskPercent: 1 } }); assert.equal(r.allowedForApproval, false); assert.ok(r.reasons.includes("open_position_count_unknown")); });
test("decision preserves the complete AI command intent without enabling execution", () => {
  const d = buildDecision({ analysis: { action: "OPEN_POSITION", rationale: "Clear setup", confidence: 0.9, riskPercent: 0.5, side: "BUY", units: 1000, stopLoss: 1.07, takeProfit: 1.09 }, market: sanitizeMarketSnapshot(market), portfolio: { openPositions: 0 } });
  assert.equal(d.commandAction, "OPEN");
  assert.equal(d.executionIntent.units, 1000);
  assert.equal(d.executionIntent.stopLoss, 1.07);
  assert.equal(d.executable, false);
});
test("decision rejects incomplete position management commands", () => {
  assert.throws(() => buildDecision({ analysis: { action: "MOVE_STOP_LOSS", rationale: "Protect profit", stopLoss: 1.08 }, market: sanitizeMarketSnapshot(market) }), /decision_position_required/);
});
test("decision rejects malformed open risk and size values", () => {
  assert.throws(() => buildDecision({ analysis: { action: "OPEN_POSITION", rationale: "entry", side: "BUY", units: 100, stopLoss: 1.07, takeProfit: 1.09 }, market: sanitizeMarketSnapshot(market), portfolio: { openPositions: 0 } }), /decision_open_parameters_required/);
});
test("central AI Core policy is the only way to authorize an executable decision", () => {
  const analysis = { action: "CLOSE_POSITION", rationale: "Exit conditions confirmed" };
  const position = { tradeId: "t1", symbol: "EUR_USD", side: "BUY", units: 100, unrealizedPnl: 0, minutesOpen: 1 };
  const marketSnapshot = sanitizeMarketSnapshot(market);
  const decision = buildDecision({ analysis, market: marketSnapshot, position, policy: { executionAuthority: "AI_CORE", executionEnabled: true } });
  assert.equal(decision.executable, true);
  assert.equal(decision.requiresHumanApproval, false);
});
test("central AI Core supports cold-start entries without historical Shadow evidence", () => {
  const d = buildDecision({
    analysis: { action: "OPEN_POSITION", rationale: "Cold-start setup based on current market conditions", riskPercent: 0.5, side: "BUY", units: 100, stopLoss: 1.07, takeProfit: 1.09 },
    market: sanitizeMarketSnapshot(market), portfolio: { openPositions: 0 },
    policy: { executionAuthority: "AI_CORE", executionEnabled: true, maxProposedRiskPercent: 1, maxOpenPositions: 2 },
    knowledge: { available: false, artifacts: [] },
  });
  assert.equal(d.executable, true);
  assert.equal(d.risk.allowedForApproval, true);
});

test("knowledge artifacts inform AI Core but are not a hard-coded 30-trade entry gate", () => {
  const base = {
    analysis: { action: "OPEN_POSITION", rationale: "Entry candidate", riskPercent: 0.5, side: "BUY", units: 100, stopLoss: 1.07, takeProfit: 1.09 },
    market: sanitizeMarketSnapshot(market), portfolio: { openPositions: 0 },
    policy: { executionAuthority: "AI_CORE", executionEnabled: true, maxProposedRiskPercent: 1, maxOpenPositions: 2 },
  };
  const empty = buildDecision({ ...base, knowledge: { available: false, artifacts: [] } });
  const fresh = buildDecision({ ...base, knowledge: { available: true, artifacts: [{ domain: "ai_core", artifact: "experience", trainingEvents: 1, value: { source: "new_live_experience" } }] } });
  assert.equal(empty.executable, true);
  assert.equal(fresh.executable, true);
});

test("unvalidated or non-Shadow knowledge does not impose a fixed sample-size gate", () => {
  const base = {
    analysis: { action: "OPEN_POSITION", rationale: "Entry candidate", riskPercent: 0.5, side: "BUY", units: 100, stopLoss: 1.07, takeProfit: 1.09 },
    market: sanitizeMarketSnapshot(market), portfolio: { openPositions: 0 },
    policy: { executionAuthority: "AI_CORE", executionEnabled: true, requireKnowledgeEvidence: true, maxProposedRiskPercent: 1, maxOpenPositions: 2 },
  };
  const weak = buildDecision({ ...base, knowledge: { available: true, artifacts: [{ domain: "patterns", artifact: "validated", trainingEvents: 40, value: { patterns: [{ validated: false, resolved: 40, expectancyPips: 2 }] } }] } });
  const wrongDomain = buildDecision({ ...base, knowledge: { available: true, artifacts: [{ domain: "expectancy", artifact: "history", trainingEvents: 100, value: { expectancy: 2 } }] } });
  assert.equal(weak.executable, true);
  assert.equal(wrongDomain.executable, true);
});
