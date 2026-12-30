"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createOandaAccountRiskProvider } = require("../../integrations/oanda-account-risk-provider");

function memoryDb() {
  const daily = new Map(); const peaks = new Map();
  return {
    async exec() {},
    async transaction(fn) { return fn(this); },
    async run(sql, ...a) {
      if (sql.startsWith("INSERT INTO ai_core_equity_risk_baselines")) {
        const key = `${a[0]}:${a[1]}`;
        if (daily.has(key)) return { changes: 0 };
        daily.set(key, { day_start_equity: a[2] }); return { changes: 1 };
      }
      if (sql.startsWith("INSERT INTO ai_core_equity_high_water")) {
        peaks.set(a[0], Math.max(peaks.get(a[0]) || 0, a[1])); return { changes: 1 };
      }
      return { changes: 0 };
    },
    async get(sql, ...a) {
      if (sql.includes("ai_core_equity_high_water")) return peaks.has(a[0]) ? { high_water_equity: peaks.get(a[0]) } : null;
      return daily.get(`${a[0]}:${a[1]}`) || null;
    },
  };
}

test("OANDA risk composition wires the exact snapshot provider into account metrics", async () => {
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  const calls = [];
  const snapshotProvider = {
    async getRiskMarketData(args) {
      calls.push(args);
      return {
        available: true,
        accountStateVersion: args.accountStateVersion,
        sourceSnapshotHash: args.sourceSnapshotHash,
        markets: { EUR_USD: { bid: 1.1, ask: 1.1002, observedAt: new Date(now).toISOString() } },
        conversionRates: { USD_GBP: { bid: 0.8, ask: 0.801, observedAt: new Date(now).toISOString() } },
      };
    },
  };
  const provider = createOandaAccountRiskProvider({
    db: memoryDb(), snapshotProvider, clock: () => now,
    getVerifiedDayStartBaseline: async ({ accountId, utcDay, requiredObservedAt }) => ({
      accountId, equity: 10_000, observedAt: requiredObservedAt,
    }),
  });
  await provider.migrate();
  const args = {
    accountState: { accountId: "practice-1", currency: "GBP", equity: 9_500, observedAt: new Date(now).toISOString(), positions: [{ symbol: "EUR_USD", side: "BUY", units: 1_000 }] },
    accountStateVersion: "acct-v1", sourceSnapshotHash: "market-v1", environment: "practice",
  };
  const result = await provider.getRiskMetrics(args);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].accountStateVersion, "acct-v1");
  assert.equal(calls[0].sourceSnapshotHash, "market-v1");
  assert.equal(result.available, true);
  assert.equal(result.dailyLossPercent, 5);
  assert.equal(result.drawdownPercent, 5);
});

test("OANDA risk composition refuses to invent a day-start baseline", async () => {
  const provider = createOandaAccountRiskProvider({
    db: memoryDb(), snapshotProvider: { getRiskMarketData: async ({ accountStateVersion, sourceSnapshotHash }) => ({ available: true, accountStateVersion, sourceSnapshotHash, markets: {}, conversionRates: {} }) },
    clock: () => Date.parse("2026-12-08T12:00:00.000Z"),
    getVerifiedDayStartBaseline: async () => null,
  });
  await provider.migrate();
  await assert.rejects(() => provider.getRiskMetrics({
    accountState: { accountId: "practice-1", currency: "GBP", equity: 9_500, observedAt: "2026-12-08T12:00:00.000Z", positions: [] },
    accountStateVersion: "acct-v1", sourceSnapshotHash: "market-v1", environment: "practice",
  }), /verified_day_start_baseline_unavailable/);
});

// Exercise the real OANDA snapshot provider rather than a mocked getRiskMarketData
// seam: market snapshot -> account snapshot -> fresh position/conversion quotes
// -> durable account-risk metrics.
test("OANDA snapshot and account-risk providers compose end-to-end with bound broker data", async () => {
  const { createLiveSnapshotProvider } = require("../../integrations/live-snapshot-provider");
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  const timestamp = new Date(now).toISOString();
  const candles = Array.from({ length: 20 }, (_, i) => ({
    time: new Date(now - (19 - i) * 300_000).toISOString(),
    complete: true,
    mid: { h: String(1.1 + i * 0.0001 + 0.0005), l: String(1.1 + i * 0.0001 - 0.0005), c: String(1.1 + i * 0.0001) },
  }));
  const prices = {
    EUR_USD: { instrument: "EUR_USD", status: "tradeable", time: timestamp, bids: [{ price: "1.101" }], asks: [{ price: "1.102" }] },
    USD_GBP: { instrument: "USD_GBP", status: "tradeable", time: timestamp, bids: [{ price: "0.79" }], asks: [{ price: "0.80" }] },
  };
  const snapshotProvider = createLiveSnapshotProvider({
    getPrice: async instrument => {
      if (!prices[instrument]) throw new Error("instrument_not_available");
      return prices[instrument];
    },
    getCandles: async () => candles,
    getAccount: async () => ({ id: "practice-1", balance: "9500", NAV: "9500", marginUsed: "100", marginAvailable: "5000", currency: "GBP" }),
    getOpenTrades: async () => [{ id: "trade-1", instrument: "EUR_USD", currentUnits: "1000", openTime: "2026-12-08T10:00:00.000Z" }],
    clock: () => now,
  });
  const riskProvider = createOandaAccountRiskProvider({
    db: memoryDb(), snapshotProvider, clock: () => now,
    getVerifiedDayStartBaseline: async ({ accountId, requiredObservedAt }) => ({ accountId, equity: 10_000, observedAt: requiredObservedAt }),
  });
  await riskProvider.migrate();
  const market = await snapshotProvider.getMarketSnapshot("EUR_USD", "M5");
  const state = await snapshotProvider.getCurrentState({ symbol: "EUR_USD", sourceSnapshotHash: market.sourceSnapshotHash });
  assert.equal(state.available, true);
  const metrics = await riskProvider.getRiskMetrics({
    accountState: state.accountState,
    accountStateVersion: state.accountStateVersion,
    sourceSnapshotHash: state.sourceSnapshotHash,
    environment: "practice",
  });
  assert.equal(metrics.available, true);
  assert.equal(metrics.dailyLossPercent, 5);
  assert.equal(metrics.drawdownPercent, 5);
  assert.ok(metrics.grossExposurePercent > 9 && metrics.grossExposurePercent < 10);
  assert.equal(metrics.accountStateVersion, state.accountStateVersion);
  assert.equal(metrics.sourceSnapshotHash, market.sourceSnapshotHash);
  await assert.rejects(() => riskProvider.getRiskMetrics({
    accountState: { ...state.accountState, equity: 9_000 },
    accountStateVersion: state.accountStateVersion,
    sourceSnapshotHash: state.sourceSnapshotHash,
    environment: "practice",
  }), /risk_account_snapshot_mismatch/);
});

test("OANDA risk provider independently calculates proposed OPEN risk from fresh entry and conversion quotes", async () => {
  const { createLiveSnapshotProvider } = require("../../integrations/live-snapshot-provider");
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  const timestamp = new Date(now).toISOString();
  const candles = Array.from({ length: 20 }, (_, i) => ({
    time: new Date(now - (19 - i) * 300_000).toISOString(), complete: true,
    mid: { h: String(1.1 + i * 0.0001 + 0.0005), l: String(1.1 + i * 0.0001 - 0.0005), c: String(1.1 + i * 0.0001) },
  }));
  const prices = {
    EUR_USD: { instrument: "EUR_USD", status: "tradeable", time: timestamp, bids: [{ price: "1.101" }], asks: [{ price: "1.102" }] },
    USD_GBP: { instrument: "USD_GBP", status: "tradeable", time: timestamp, bids: [{ price: "0.79" }], asks: [{ price: "0.80" }] },
  };
  const snapshotProvider = createLiveSnapshotProvider({
    getPrice: async instrument => { if (!prices[instrument]) throw new Error("instrument_not_available"); return prices[instrument]; },
    getCandles: async () => candles,
    getAccount: async () => ({ id: "practice-risk", balance: "10000", NAV: "10000", marginUsed: "0", marginAvailable: "10000", currency: "GBP" }),
    getOpenTrades: async () => [], clock: () => now,
  });
  const riskProvider = createOandaAccountRiskProvider({
    db: memoryDb(), snapshotProvider, clock: () => now,
    getVerifiedDayStartBaseline: async ({ accountId, requiredObservedAt }) => ({ accountId, equity: 10000, observedAt: requiredObservedAt }),
  });
  await riskProvider.migrate();
  const market = await snapshotProvider.getMarketSnapshot("EUR_USD", "M5");
  const state = await snapshotProvider.getCurrentState({ symbol: "EUR_USD", sourceSnapshotHash: market.sourceSnapshotHash });
  const command = { action: "OPEN", symbol: "EUR_USD", side: "BUY", units: 1000, stopLoss: 1.101 };
  const metrics = await riskProvider.getRiskMetrics({
    accountState: state.accountState, accountStateVersion: state.accountStateVersion,
    sourceSnapshotHash: state.sourceSnapshotHash, environment: "practice", command,
  });
  assert.ok(Math.abs(metrics.proposedTradeRiskPercent - 0.0079) < 1e-8);
});
