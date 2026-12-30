"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDecisionAuthority } = require("../integrations/decision-authority");

test("AI CORE authority evaluates and dispatches only its own HOLD command", async () => {
  const calls = [];
  const service = {
    async observeMarket(market) { calls.push(["observe", market.symbol]); },
    async decide() {
      return { decisionId: "decision-1", action: "HOLD", rationale: "hold", riskPercent: null,
        executionIntent: { action: "HOLD", symbol: "EUR_USD", tradeId: null, side: null, units: null, stopLoss: null, takeProfit: null, closeUnits: null } };
    },
  };
  const snapshotProvider = {
    async getMarketSnapshot(symbol) { return { market: { symbol }, sourceSnapshotHash: "snapshot-hash" }; },
    async getCurrentState() { return { available: true, accountStateVersion: "account-v1", accountState: { positions: [], balance: 100, marginUsed: 0, currency: "GBP" } }; },
  };
  const dispatcher = { async dispatch(command) { calls.push(["dispatch", command.action]); return { accepted: true, status: "NO_ACTION" }; } };
  const authority = createDecisionAuthority({ service, snapshotProvider, dispatcher, symbols: ["EUR_USD"] });
  const result = await authority.runOnce();
  assert.equal(result.mode, "AI_CORE_SOLE_DECISION_AUTHORITY");
  assert.equal(result.results[0].status, "PROCESSED");
  assert.deepEqual(calls, [["observe", "EUR_USD"], ["dispatch", "HOLD"]]);
});

test("AI CORE authority blocks when verified account state is unavailable", async () => {
  const service = { async observeMarket() {}, async decide() { throw new Error("must_not_decide"); } };
  const snapshotProvider = {
    async getMarketSnapshot(symbol) { return { market: { symbol }, sourceSnapshotHash: "snapshot-hash" }; },
    async getCurrentState() { return { available: false, reason: "broker_snapshot_missing" }; },
  };
  let dispatched = false;
  const dispatcher = { async dispatch() { dispatched = true; } };
  const authority = createDecisionAuthority({ service, snapshotProvider, dispatcher, symbols: ["EUR_USD"] });
  const result = await authority.runOnce();
  assert.equal(result.results[0].status, "BLOCKED");
  assert.equal(result.results[0].reason, "broker_snapshot_missing");
  assert.equal(dispatched, false);
});
