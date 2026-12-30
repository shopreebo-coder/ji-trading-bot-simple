"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createAccountRiskMetricsProvider } = require("../../execution/account-risk-metrics-provider");

function memoryDb() {
  const daily = new Map(); const peaks = new Map();
  return {
    async exec() {},
    async transaction(fn) { return fn(this); },
    async run(sql, ...a) {
      if (sql.startsWith("INSERT INTO ai_core_equity_risk_baselines")) {
        const k = `${a[0]}:${a[1]}`; if (daily.has(k)) return { changes: 0 }; daily.set(k, { day_start_equity: a[2] }); return { changes: 1 };
      }
      if (sql.startsWith("INSERT INTO ai_core_equity_high_water")) { peaks.set(a[0], Math.max(peaks.get(a[0]) || 0, a[1])); return { changes: 1 }; }
      return { changes: 0 };
    },
    async get(sql, ...a) {
      if (sql.includes("ai_core_equity_high_water")) return peaks.has(a[0]) ? { high_water_equity: peaks.get(a[0]) } : null;
      return daily.get(`${a[0]}:${a[1]}`) || null;
    },
  };
}

const now = Date.parse("2026-12-08T12:00:00.000Z");
const state = { accountId: "practice-1", currency: "GBP", equity: 9_500, observedAt: new Date(now).toISOString(), positions: [{ symbol: "EUR_USD", side: "BUY", units: 1_000 }] };
const base = {
  db: memoryDb(), clock: () => now,
  getVerifiedDayStartBaseline: async () => ({ accountId: "practice-1", equity: 10_000, observedAt: "2026-12-08T00:00:00.000Z" }),
  getRiskMarketData: async ({ sourceSnapshotHash }) => ({
    available: true, sourceSnapshotHash, accountStateVersion: "acct-v1",
    markets: { EUR_USD: { bid: 1.1, ask: 1.1002, observedAt: new Date(now).toISOString() } },
    conversionRates: { USD_GBP: { bid: 0.8, ask: 0.801, observedAt: new Date(now).toISOString() } },
  }),
};

test("provider composes durable loss, drawdown and gross exposure with snapshot binding", async () => {
  const provider = createAccountRiskMetricsProvider(base); await provider.migrate();
  const result = await provider.getRiskMetrics({ accountState: state, accountStateVersion: "acct-v1", sourceSnapshotHash: "snap-v1", environment: "practice" });
  assert.equal(result.available, true);
  assert.equal(result.dailyLossPercent, 5);
  assert.equal(result.drawdownPercent, 5);
  assert.ok(Math.abs(result.grossExposurePercent - 9.263157894736842) < 1e-9);
  assert.equal(result.accountStateVersion, "acct-v1");
  assert.equal(result.sourceSnapshotHash, "snap-v1");
});

test("provider refuses a day-start baseline not observed exactly at UTC midnight", async () => {
  const provider = createAccountRiskMetricsProvider({ ...base, db: memoryDb(), getVerifiedDayStartBaseline: async () => ({ accountId: "practice-1", equity: 10_000, observedAt: "2026-12-08T00:01:00.000Z" }) });
  await provider.migrate();
  await assert.rejects(() => provider.getRiskMetrics({ accountState: state, accountStateVersion: "acct-v1", sourceSnapshotHash: "snap-v1", environment: "practice" }), /verified_day_start_baseline_unavailable/);
});

test("provider refuses risk market data not bound to the exact source snapshot", async () => {
  const provider = createAccountRiskMetricsProvider({ ...base, db: memoryDb(), getRiskMarketData: async () => ({ available: true, sourceSnapshotHash: "other", accountStateVersion: "acct-v1", markets: {}, conversionRates: {} }) });
  await provider.migrate();
  await assert.rejects(() => provider.getRiskMetrics({ accountState: state, accountStateVersion: "acct-v1", sourceSnapshotHash: "snap-v1", environment: "practice" }), /market_data_unavailable_or_unbound/);
});

test("invalid market snapshot does not advance durable equity high-water", async () => {
  const db = memoryDb();
  const provider = createAccountRiskMetricsProvider({
    ...base, db,
    getRiskMarketData: async () => ({ available: false }),
  });
  await provider.migrate();
  await assert.rejects(() => provider.getRiskMetrics({
    accountState: { ...state, equity: 12_000 }, accountStateVersion: "acct-v1",
    sourceSnapshotHash: "snap-v1", environment: "practice",
  }), /market_data_unavailable_or_unbound/);
  assert.equal(db._unused, undefined);
  // No baseline/high-water rows are written before market data is validated.
  assert.equal(await db.get("SELECT high_water_equity FROM ai_core_equity_high_water", "practice-1"), null);
});

test("invalid proposed OPEN risk does not mutate durable day baseline or equity high-water", async () => {
  const db = memoryDb();
  let baselineLookups = 0;
  const provider = createAccountRiskMetricsProvider({
    ...base,
    db,
    getVerifiedDayStartBaseline: async () => {
      baselineLookups += 1;
      return { accountId: "practice-1", equity: 10_000, observedAt: "2026-12-08T00:00:00.000Z" };
    },
  });
  await provider.migrate();
  await assert.rejects(() => provider.getRiskMetrics({
    accountState: { ...state, positions: [] },
    accountStateVersion: "acct-v1",
    sourceSnapshotHash: "snap-v1",
    environment: "practice",
    command: { action: "OPEN", symbol: "EUR_USD", side: "BUY", units: 1_000, stopLoss: 1.2 },
  }), /risk_stop_loss_wrong_side/);
  assert.equal(baselineLookups, 0);
  assert.equal(await db.get("SELECT high_water_equity FROM ai_core_equity_high_water", "practice-1"), null);
  assert.equal(await db.get("SELECT day_start_equity FROM ai_core_equity_risk_baselines", "practice-1", "2026-12-08"), null);
});


test("provider rejects stale account snapshots before market reads or durable writes", async () => {
  const db = memoryDb();
  let marketReads = 0;
  const provider = createAccountRiskMetricsProvider({
    ...base,
    db,
    getRiskMarketData: async (args) => { marketReads += 1; return base.getRiskMarketData(args); },
  });
  await provider.migrate();
  await assert.rejects(() => provider.getRiskMetrics({
    accountState: { ...state, observedAt: "2026-12-08T11:59:00.000Z" },
    accountStateVersion: "acct-v1", sourceSnapshotHash: "snap-v1", environment: "practice",
  }), /risk_account_snapshot_stale_or_invalid/);
  assert.equal(marketReads, 0);
  assert.equal(await db.get("SELECT high_water_equity FROM ai_core_equity_high_water", "practice-1"), null);
});

test("provider rejects account snapshots timestamped too far in the future", async () => {
  const provider = createAccountRiskMetricsProvider({ ...base, db: memoryDb() });
  await provider.migrate();
  await assert.rejects(() => provider.getRiskMetrics({
    accountState: { ...state, observedAt: "2026-12-08T12:00:10.000Z" },
    accountStateVersion: "acct-v1", sourceSnapshotHash: "snap-v1", environment: "practice",
  }), /risk_account_snapshot_stale_or_invalid/);
});


test("provider rejects invalid freshness configuration instead of disabling stale checks", () => {
  assert.throws(() => createAccountRiskMetricsProvider({ ...base, maxAccountStateAgeMs: Number.NaN }), /freshness_limits_invalid/);
  assert.throws(() => createAccountRiskMetricsProvider({ ...base, maxQuoteAgeMs: -1 }), /freshness_limits_invalid/);
});
