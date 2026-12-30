"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { AICoreService } = require("../../core/service");

test("AICoreService blocks a recommendation-only decision from becoming a broker command", async () => {
  const saved = [];
  const store = {
    async saveDecision(decision) { saved.push(decision); },
    async appendObservation() {},
  };
  const model = {
    async analyze() {
      return { action: "OPEN_POSITION", rationale: "model decision", riskPercent: 0.5, side: "BUY", units: 1000, stopLoss: 1.07, takeProfit: 1.09 };
    },
  };
  const service = new AICoreService({ store, model, policy: { maxProposedRiskPercent: 1 } });
  const result = await service.decideCommand({
    market: { symbol: "EUR_USD", bid: 1.08, ask: 1.0801, timeframe: "M5" },
    portfolio: { openPositions: 0 },
    accountStateVersion: "acct-v3",
    correlationId: "cycle-test",
    nowMs: 1_800_000_000_000,
  });
  assert.equal(saved.length, 1);
  assert.equal(result.blocked, true);
  assert.equal(result.command, null);
  assert.equal(result.reason, "ai_core_decision_not_authorized_for_execution");
});

test("AICoreService refuses to issue an entry command when portfolio state is unknown", async () => {
  const store = { async saveDecision() {}, async appendObservation() {} };
  const model = { async analyze() { return { action: "OPEN_POSITION", rationale: "model decision", riskPercent: 0.5, side: "BUY", units: 1000, stopLoss: 1.07, takeProfit: 1.09 }; } };
  const service = new AICoreService({ store, model, policy: { maxProposedRiskPercent: 1 } });
  const result = await service.decideCommand({ market: { symbol: "EUR_USD", bid: 1.08, ask: 1.0801 }, accountStateVersion: "acct-v3" });
  assert.equal(result.blocked, true);
  assert.equal(result.command, null);
  assert.equal(result.reason, "ai_core_decision_not_authorized_for_execution");
});
