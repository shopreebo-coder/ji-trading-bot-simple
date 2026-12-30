"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLiveExecutionHost } = require("../../integrations/live-execution-host");

function deps(overrides = {}) {
  const db = {
    async exec() {},
    async run(sql, ...args) {
      if (sql.startsWith("INSERT")) return { changes: 1 };
      if (sql.startsWith("UPDATE")) return { changes: 1 };
      return { changes: 0 };
    },
    async get() { return null; },
  };
  const brokerPort = {
    environment: "practice",
    async execute() { return { status: "FILLED", brokerResponse: { id: "100", type: "ORDER_FILL" } }; },
  };
  return {
    db, brokerPort,
    getCurrentState: async () => ({
      available: true, accountStateVersion: "acct-v1", sourceSnapshotHash: "market-v1",
      account: { equity: 10000, marginAvailable: 5000, dailyLossPercent: 1, drawdownPercent: 2, grossExposurePercent: 10, openPositions: 1 },
      market: { bid: 1.1, ask: 1.10002 }, positions: [],
    }),
    getRiskMetrics: async ({ accountStateVersion, sourceSnapshotHash }) => ({
      available: true, accountStateVersion, sourceSnapshotHash, observedAt: new Date().toISOString(),
      dailyLossPercent: 0, drawdownPercent: 0, grossExposurePercent: 0, proposedTradeRiskPercent: 0.5,
    }),
    getSafetyPolicy: async () => ({
      maxDailyLossPercent: 3, maxDrawdownPercent: 10, maxGrossExposurePercent: 50,
      maxOpenPositions: 2, minMarginAvailable: 100, maxRiskPercent: 1,
      minStopDistance: { EUR_USD: 0.0001 }, pricePrecision: { EUR_USD: 5 },
    }),
    recordEvent: async () => {},
    executionEnabled: true,
    ...overrides,
  };
}

test("execution host is opt-in and never calls OANDA without explicit approval", async () => {
  let brokerCalls = 0;
  const dependencies = deps({
    executionEnabled: false,
    brokerPort: { environment: "practice", async execute() { brokerCalls++; return { status: "FILLED" }; } },
  });
  const disabled = createLiveExecutionHost(dependencies);
  assert.equal(disabled.executionEnabled, false);
  const result = await disabled.dispatcher.dispatch({ commandId: "cmd-disabled" });
  assert.equal(result.status, "REJECTED");
  assert.equal(result.reason, "execution_not_explicitly_approved");
  assert.equal(brokerCalls, 0);
});

test("execution host requires a trusted account-risk metrics provider", () => {
  const dependencies = deps();
  delete dependencies.getRiskMetrics;
  assert.throws(() => createLiveExecutionHost(dependencies), /dependencies_required/);
});

test("execution host rejects live broker port without separate approval", () => {
  assert.throws(() => createLiveExecutionHost(deps({ brokerPort: { environment: "live", execute: async () => ({ status: "FILLED" }) } })), /separate_explicit_approval/);
});

test("execution host requires the Live-owned broker port", () => {
  assert.throws(() => createLiveExecutionHost(deps({ brokerPort: null })), /live_owned_oanda_broker_port_required/);
});

test("practice host migrates durable ledger and dispatches through Live-owned adapter", async () => {
  const host = createLiveExecutionHost(deps());
  assert.equal(host.environment, "practice");
  await host.migrate();
  const now = Date.now();
  const result = await host.dispatcher.dispatch({
    apiVersion: "1.0", messageId: "cmd-1", decisionId: "dec-1", correlationId: "corr-1",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 10_000).toISOString(),
    sourceSnapshotHash: "market-v1", accountStateVersion: "acct-v1", action: "OPEN",
    reasonCode: "test", symbol: "EUR_USD", side: "BUY", units: 100, riskPercent: 0.5,
    stopLoss: 1.099, takeProfit: 1.102,
  });
  assert.equal(result.status, "FILLED");
  assert.equal(result.accepted, true);
});

test("host vetoes an OPEN command when safety policy cannot be loaded", async () => {
  const host = createLiveExecutionHost(deps({ getSafetyPolicy: async () => null }));
  await host.migrate();
  const now = Date.now();
  const result = await host.dispatcher.dispatch({
    apiVersion: "1.0", messageId: "cmd-policy-missing", decisionId: "dec-1", correlationId: "corr-1",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 10_000).toISOString(),
    sourceSnapshotHash: "market-v1", accountStateVersion: "acct-v1", action: "OPEN",
    reasonCode: "test", symbol: "EUR_USD", side: "BUY", units: 100, riskPercent: 0.5,
    stopLoss: 1.099, takeProfit: 1.102,
  });
  assert.equal(result.status, "REJECTED");
  assert.equal(result.reason, "safety_policy_unavailable");
});

test("host never exposes API key in its returned surface", () => {
  const host = createLiveExecutionHost(deps());
  assert.equal(Object.hasOwn(host, "apiKey"), false);
  assert.equal(Object.hasOwn(host, "adapter"), false);
});

test("host canonicalizes nested OANDA snapshots but fails closed when risk metrics are unavailable", async () => {
  const host = createLiveExecutionHost(deps({
    getRiskMetrics: async () => { throw new Error("provider_unavailable"); },
    getCurrentState: async () => ({
      available: true, accountStateVersion: "acct-nested-v1", sourceSnapshotHash: "market-v1",
      accountState: {
        equity: 10000, marginAvailable: 5000, currency: "GBP",
        positions: [{ tradeId: "t-1", symbol: "EUR_USD", side: "BUY", units: 1000, stopLoss: 1.09 }],
      },
      market: { bid: 1.1, ask: 1.10002 },
    }),
  }));
  await host.migrate();
  const now = Date.now();
  const result = await host.dispatcher.dispatch({
    apiVersion: "1.0", messageId: "cmd-nested-state", decisionId: "dec-1", correlationId: "corr-1",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 10_000).toISOString(),
    sourceSnapshotHash: "market-v1", accountStateVersion: "acct-nested-v1", action: "OPEN",
    reasonCode: "test", symbol: "EUR_USD", side: "BUY", units: 100, riskPercent: 0.5,
    stopLoss: 1.099, takeProfit: 1.102,
  });
  assert.equal(result.status, "REJECTED");
  assert.equal(result.reason, "account_risk_metrics_unavailable");
});

test("host accepts account risk metrics only when fresh and bound to the exact account snapshot", async () => {
  const host = createLiveExecutionHost(deps({
    getCurrentState: async () => ({
      available: true, accountStateVersion: "acct-bound-v1", sourceSnapshotHash: "market-v1",
      accountState: { equity: 10000, marginAvailable: 5000, positions: [] },
      market: { bid: 1.1, ask: 1.10002 },
    }),
    getRiskMetrics: async () => ({
      available: true, accountStateVersion: "acct-bound-v1", sourceSnapshotHash: "market-v1", observedAt: new Date().toISOString(),
      dailyLossPercent: 0.5, drawdownPercent: 1, grossExposurePercent: 10, proposedTradeRiskPercent: 0.5,
    }),
    getSafetyPolicy: async () => ({
      maxDailyLossPercent: 3, maxDrawdownPercent: 10, maxGrossExposurePercent: 50,
      maxOpenPositions: 2, minMarginAvailable: 100, maxRiskPercent: 1,
      minStopDistance: { EUR_USD: 0.0001 }, pricePrecision: { EUR_USD: 5 },
    }),
  }));
  await host.migrate();
  const now = Date.now();
  const result = await host.dispatcher.dispatch({
    apiVersion: "1.0", messageId: "cmd-bound-metrics", decisionId: "dec-1", correlationId: "corr-1",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 10_000).toISOString(),
    sourceSnapshotHash: "market-v1", accountStateVersion: "acct-bound-v1", action: "OPEN",
    reasonCode: "test", symbol: "EUR_USD", side: "BUY", units: 100, riskPercent: 0.5,
    stopLoss: 1.099, takeProfit: 1.102,
  });
  assert.equal(result.status, "FILLED");
});

test("host rejects risk metrics from a different account snapshot", async () => {
  const host = createLiveExecutionHost(deps({
    getRiskMetrics: async () => ({
      available: true, accountStateVersion: "another-snapshot", sourceSnapshotHash: "market-v1", observedAt: new Date().toISOString(),
      dailyLossPercent: 0, drawdownPercent: 0, grossExposurePercent: 0,
    }),
  }));
  await host.migrate();
  const now = Date.now();
  const result = await host.dispatcher.dispatch({
    apiVersion: "1.0", messageId: "cmd-unbound-metrics", decisionId: "dec-1", correlationId: "corr-1",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 10_000).toISOString(),
    sourceSnapshotHash: "market-v1", accountStateVersion: "acct-v1", action: "OPEN",
    reasonCode: "test", symbol: "EUR_USD", side: "BUY", units: 100, riskPercent: 0.5,
    stopLoss: 1.099, takeProfit: 1.102,
  });
  assert.equal(result.status, "REJECTED");
  assert.equal(result.reason, "account_risk_metrics_stale_or_unbound");
});


test("host rejects risk metrics bound to the account but not the market snapshot", async () => {
  const host = createLiveExecutionHost(deps({
    getRiskMetrics: async () => ({
      available: true, accountStateVersion: "acct-v1", sourceSnapshotHash: "different-market", observedAt: new Date().toISOString(),
      dailyLossPercent: 0, drawdownPercent: 0, grossExposurePercent: 0,
    }),
  }));
  await host.migrate();
  const now = Date.now();
  const result = await host.dispatcher.dispatch({
    apiVersion: "1.0", messageId: "cmd-market-unbound", decisionId: "dec-1", correlationId: "corr-1",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 10_000).toISOString(),
    sourceSnapshotHash: "market-v1", accountStateVersion: "acct-v1", action: "OPEN",
    reasonCode: "test", symbol: "EUR_USD", side: "BUY", units: 100, riskPercent: 0.5,
    stopLoss: 1.099, takeProfit: 1.102,
  });
  assert.equal(result.status, "REJECTED");
  assert.equal(result.reason, "account_risk_metrics_stale_or_unbound");
});

test("host rejects negative or non-finite account risk metrics", async () => {
  const host = createLiveExecutionHost(deps({
    getRiskMetrics: async () => ({
      available: true, accountStateVersion: "acct-v1", sourceSnapshotHash: "market-v1", observedAt: new Date().toISOString(),
      dailyLossPercent: -1, drawdownPercent: 0, grossExposurePercent: 0,
    }),
  }));
  await host.migrate();
  const now = Date.now();
  const result = await host.dispatcher.dispatch({
    apiVersion: "1.0", messageId: "cmd-invalid-metric", decisionId: "dec-1", correlationId: "corr-1",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 10_000).toISOString(),
    sourceSnapshotHash: "market-v1", accountStateVersion: "acct-v1", action: "OPEN",
    reasonCode: "test", symbol: "EUR_USD", side: "BUY", units: 100, riskPercent: 0.5,
    stopLoss: 1.099, takeProfit: 1.102,
  });
  assert.equal(result.status, "REJECTED");
  assert.equal(result.reason, "account_risk_metric_dailyLossPercent_invalid");
});

test("host rejects a declared risk that differs from independently calculated stop risk", async () => {
  const host = createLiveExecutionHost(deps({
    getRiskMetrics: async ({ accountStateVersion, sourceSnapshotHash }) => ({
      available: true, accountStateVersion, sourceSnapshotHash, observedAt: new Date().toISOString(),
      dailyLossPercent: 0, drawdownPercent: 0, grossExposurePercent: 0,
      proposedTradeRiskPercent: 0.25,
    }),
  }));
  await host.migrate();
  const now = Date.now();
  const result = await host.dispatcher.dispatch({
    apiVersion: "1.0", messageId: "cmd-risk-mismatch", decisionId: "dec-1", correlationId: "corr-1",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 10_000).toISOString(),
    sourceSnapshotHash: "market-v1", accountStateVersion: "acct-v1", action: "OPEN",
    reasonCode: "test", symbol: "EUR_USD", side: "BUY", units: 100, riskPercent: 0.5,
    stopLoss: 1.099, takeProfit: 1.102,
  });
  assert.equal(result.status, "REJECTED");
  assert.equal(result.reason, "declared_risk_does_not_match_calculated_risk");
});

test("host rejects OPEN when independent calculated risk is absent", async () => {
  const host = createLiveExecutionHost(deps({
    getRiskMetrics: async ({ accountStateVersion, sourceSnapshotHash }) => ({
      available: true, accountStateVersion, sourceSnapshotHash, observedAt: new Date().toISOString(),
      dailyLossPercent: 0, drawdownPercent: 0, grossExposurePercent: 0,
    }),
  }));
  await host.migrate();
  const now = Date.now();
  const result = await host.dispatcher.dispatch({
    apiVersion: "1.0", messageId: "cmd-risk-absent", decisionId: "dec-1", correlationId: "corr-1",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 10_000).toISOString(),
    sourceSnapshotHash: "market-v1", accountStateVersion: "acct-v1", action: "OPEN",
    reasonCode: "test", symbol: "EUR_USD", side: "BUY", units: 100, riskPercent: 0.5,
    stopLoss: 1.099, takeProfit: 1.102,
  });
  assert.equal(result.status, "REJECTED");
  assert.equal(result.reason, "declared_risk_does_not_match_calculated_risk");
});

test("execution host runs durable lifecycle hooks around a full CLOSE command", async () => {
  const calls = [];
  const host = createLiveExecutionHost(deps({
    getCurrentState: async () => ({
      available: true, accountStateVersion: "acct-close-v1", sourceSnapshotHash: "market-v1",
      market: { bid: 1.1, ask: 1.10002 },
      positions: [{ tradeId: "trade-1", symbol: "EUR_USD", side: "BUY", units: 100 }],
    }),
    beforeExecute: async command => { calls.push(["before", command.tradeId]); return { intentId: "intent-1" }; },
    afterExecute: async (command, result, state, context) => { calls.push(["after", result.status, context.intentId]); },
  }));
  await host.migrate();
  const now = Date.now();
  const result = await host.dispatcher.dispatch({
    apiVersion: "1.0", messageId: "cmd-close-hook", decisionId: "dec-close", correlationId: "corr-close",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 10_000).toISOString(),
    sourceSnapshotHash: "market-v1", accountStateVersion: "acct-close-v1", action: "CLOSE",
    reasonCode: "ai_core_exit", symbol: "EUR_USD", tradeId: "trade-1",
  });
  assert.equal(result.status, "FILLED");
  assert.deepEqual(calls, [["before", "trade-1"], ["after", "FILLED", "intent-1"]]);
});

test("execution host vetoes partial closes until durable partial-close recovery is supported", async () => {
  const host = createLiveExecutionHost(deps({
    getCurrentState: async () => ({
      available: true, accountStateVersion: "acct-partial-v1", sourceSnapshotHash: "market-v1",
      market: { bid: 1.1, ask: 1.10002 },
      positions: [{ tradeId: "trade-1", symbol: "EUR_USD", side: "BUY", units: 100 }],
    }),
  }));
  await host.migrate();
  const now = Date.now();
  const result = await host.dispatcher.dispatch({
    apiVersion: "1.0", messageId: "cmd-partial-veto", decisionId: "dec-partial", correlationId: "corr-partial",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 10_000).toISOString(),
    sourceSnapshotHash: "market-v1", accountStateVersion: "acct-partial-v1", action: "PARTIAL_CLOSE",
    reasonCode: "ai_core_reduce", symbol: "EUR_USD", tradeId: "trade-1", closeUnits: 10,
  });
  assert.equal(result.status, "REJECTED");
  assert.equal(result.reason, "partial_close_requires_durable_partial_recovery");
});
