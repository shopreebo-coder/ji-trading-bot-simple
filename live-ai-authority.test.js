"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLiveAIAuthority } = require("../../integrations/live-ai-authority");

const snapshot = {
  available: true,
  market: { symbol: "EUR_USD", bid: 1.1, ask: 1.1002, source: "test", timeframe: "M5", observedAt: new Date().toISOString() },
  position: null,
  portfolio: { openPositions: 0 },
  accountState: { accountStateVersion: "acct-v1", observedAt: new Date().toISOString(), positions: [], balance: 1000, marginUsed: 0, currency: "GBP" },
  accountStateVersion: "acct-v1",
};
const policy = { available: true, maxOpenPositions: 2, maxProposedRiskPercent: 0.5 };
function setup(overrides = {}) {
  const calls = { decide: 0, dispatch: 0 };
  const service = {
    async decideCommand(args) {
      calls.decide++;
      assert.equal(args.accountStateVersion, "acct-v1");
      return { decision: { decisionId: "decision-1" }, command: { action: "HOLD" }, blocked: false };
    },
  };
  const dispatcher = { async dispatch(command) { calls.dispatch++; return { status: "NO_ACTION", accepted: true, command }; } };
  const authority = createLiveAIAuthority({
    enabled: true, service, dispatcher,
    getDecisionSnapshot: async () => snapshot,
    getPortfolioPolicy: async () => policy,
    ...overrides,
  });
  return { authority, calls };
}

test("requires explicit enablement", () => {
  assert.throws(() => createLiveAIAuthority({}), /ai_core_decision_service_required/);
});

test("routes a validated AI CORE command to dispatcher", async () => {
  const { authority, calls } = setup();
  const result = await authority.decideAndDispatch({ symbol: "EUR_USD" });
  assert.equal(result.status, "NO_ACTION");
  assert.equal(result.authority, "AI_CORE");
  assert.deepEqual(calls, { decide: 1, dispatch: 1 });
});

test("blocks missing snapshots without legacy fallback or dispatch", async () => {
  const { authority, calls } = setup({ getDecisionSnapshot: async () => ({ available: false }) });
  const result = await authority.decideAndDispatch({ symbol: "EUR_USD" });
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.reason, "ai_core_decision_snapshot_unavailable_or_unbound");
  assert.deepEqual(calls, { decide: 0, dispatch: 0 });
});

test("blocks missing portfolio policy before asking AI CORE", async () => {
  const { authority, calls } = setup({ getPortfolioPolicy: async () => null });
  const result = await authority.decideAndDispatch({ symbol: "EUR_USD" });
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.reason, "ai_core_portfolio_policy_unavailable");
  assert.deepEqual(calls, { decide: 0, dispatch: 0 });
});

test("blocks AI CORE failures without invoking dispatcher", async () => {
  const { authority, calls } = setup({ service: { async decideCommand() { calls.decide++; throw new Error("model_timeout"); } } });
  const result = await authority.decideAndDispatch({ symbol: "EUR_USD" });
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.reason, "model_timeout");
  assert.deepEqual(calls, { decide: 1, dispatch: 0 });
});

test("blocks risk-vetoed decisions without dispatch", async () => {
  const { authority, calls } = setup({ service: { async decideCommand() { calls.decide++; return { blocked: true, reason: "risk_policy_veto", command: null }; } } });
  const result = await authority.decideAndDispatch({ symbol: "EUR_USD" });
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.reason, "risk_policy_veto");
  assert.deepEqual(calls, { decide: 1, dispatch: 0 });
});

test("prevents overlapping decisions for one authority instance", async () => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const { authority } = setup({ getDecisionSnapshot: async () => { await wait; return snapshot; } });
  const first = authority.decideAndDispatch({ symbol: "EUR_USD" });
  const second = await authority.decideAndDispatch({ symbol: "EUR_USD" });
  assert.equal(second.reason, "ai_core_decision_already_in_flight");
  release();
  assert.equal((await first).status, "NO_ACTION");
});


test("blocks missing or stale market timestamps before AI CORE", async () => {
  const stale = { ...snapshot, market: { ...snapshot.market, observedAt: "2020-01-01T00:00:00.000Z" } };
  const { authority, calls } = setup({ getDecisionSnapshot: async () => stale });
  const result = await authority.decideAndDispatch({ symbol: "EUR_USD" });
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.reason, "ai_core_market_snapshot_stale_invalid_or_mismatched");
  assert.deepEqual(calls, { decide: 0, dispatch: 0 });
});

test("blocks market symbol mismatch before AI CORE", async () => {
  const wrongSymbol = { ...snapshot, market: { ...snapshot.market, symbol: "GBP_USD" } };
  const { authority, calls } = setup({ getDecisionSnapshot: async () => wrongSymbol });
  const result = await authority.decideAndDispatch({ symbol: "EUR_USD" });
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.reason, "ai_core_market_snapshot_stale_invalid_or_mismatched");
  assert.deepEqual(calls, { decide: 0, dispatch: 0 });
});

test("blocks stale account snapshots before AI CORE", async () => {
  const stale = { ...snapshot, accountState: { ...snapshot.accountState, observedAt: "2020-01-01T00:00:00.000Z" } };
  const { authority, calls } = setup({ getDecisionSnapshot: async () => stale });
  const result = await authority.decideAndDispatch({ symbol: "EUR_USD" });
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.reason, "ai_core_account_snapshot_stale_or_invalid");
  assert.deepEqual(calls, { decide: 0, dispatch: 0 });
});

test("blocks account snapshot version mismatch before AI CORE", async () => {
  const mismatch = { ...snapshot, accountState: { ...snapshot.accountState, accountStateVersion: "acct-v2" } };
  const { authority, calls } = setup({ getDecisionSnapshot: async () => mismatch });
  const result = await authority.decideAndDispatch({ symbol: "EUR_USD" });
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.reason, "ai_core_decision_snapshot_unavailable_or_unbound");
  assert.deepEqual(calls, { decide: 0, dispatch: 0 });
});
