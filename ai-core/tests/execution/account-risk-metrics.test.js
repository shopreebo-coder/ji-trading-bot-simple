"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateGrossExposurePercent, DurableEquityBaselineStore } = require("../../execution/account-risk-metrics");

const now = Date.parse("2026-12-08T12:00:00.000Z");
const stamp = new Date(now).toISOString();

test("gross exposure converts each open FX notional into account currency", () => {
  const result = calculateGrossExposurePercent({
    positions: [{ symbol: "EUR_USD", side: "BUY", units: 1000 }],
    markets: { EUR_USD: { bid: 1.1, ask: 1.1002, observedAt: stamp } },
    accountCurrency: "GBP", equity: 10_000,
    conversionRates: { USD_GBP: { bid: 0.8, ask: 0.801, observedAt: stamp } }, nowMs: now,
  });
  assert.ok(Math.abs(result.grossExposurePercent - 8.8) < 1e-9);
});

test("gross exposure rejects missing or stale conversion quotes", () => {
  const input = {
    positions: [{ symbol: "EUR_USD", side: "SELL", units: 1000 }],
    markets: { EUR_USD: { bid: 1.1, ask: 1.1002, observedAt: stamp } },
    accountCurrency: "GBP", equity: 10_000, nowMs: now,
  };
  assert.throws(() => calculateGrossExposurePercent(input), /conversion_rates_unavailable/);
  assert.throws(() => calculateGrossExposurePercent({ ...input, conversionRates: { USD_GBP: { bid: 0.8, ask: 0.801, observedAt: "2026-12-08T11:00:00.000Z" } } }), /conversion_rate_stale/);
});

function memoryDb() {
  const daily = new Map();
  const peaks = new Map();
  return {
    async exec() {},
    async transaction(fn) { return fn(this); },
    async run(sql, ...args) {
      if (sql.startsWith("INSERT INTO ai_core_equity_risk_baselines")) {
        const key = `${args[0]}:${args[1]}`;
        if (daily.has(key)) return { changes: 0 };
        daily.set(key, { day_start_equity: args[2] });
        return { changes: 1 };
      }
      if (sql.startsWith("INSERT INTO ai_core_equity_high_water")) {
        peaks.set(args[0], Math.max(peaks.get(args[0]) || 0, args[1]));
        return { changes: 1 };
      }
      return { changes: 0 };
    },
    async get(sql, ...args) {
      if (sql.includes("ai_core_equity_high_water")) return peaks.has(args[0]) ? { high_water_equity: peaks.get(args[0]) } : null;
      return daily.get(`${args[0]}:${args[1]}`) || null;
    },
  };
}

test("durable baseline computes daily loss and drawdown without lowering high-water mark", async () => {
  const store = new DurableEquityBaselineStore({ db: memoryDb() });
  await store.migrate();
  await store.establishDayBaseline({ accountId: "practice-1", utcDay: "2026-12-08", dayStartEquity: 10_000, observedAt: stamp });
  const first = await store.observeEquity({ accountId: "practice-1", utcDay: "2026-12-08", equity: 9_500, observedAt: stamp });
  assert.equal(first.dailyLossPercent, 5);
  assert.equal(first.drawdownPercent, 5);
  const recovered = await store.observeEquity({ accountId: "practice-1", utcDay: "2026-12-08", equity: 9_800, observedAt: stamp });
  assert.equal(recovered.dailyLossPercent, 2);
  assert.equal(recovered.drawdownPercent, 2);
  const lower = await store.observeEquity({ accountId: "practice-1", utcDay: "2026-12-08", equity: 9_600, observedAt: stamp });
  assert.ok(Math.abs(lower.drawdownPercent - 4) < 1e-9);
  await store.establishDayBaseline({ accountId: "practice-1", utcDay: "2026-12-09", dayStartEquity: 9_700, observedAt: "2026-12-09T00:00:00.000Z" });
  const nextDay = await store.observeEquity({ accountId: "practice-1", utcDay: "2026-12-09", equity: 9_600, observedAt: "2026-12-09T00:01:00.000Z" });
  assert.ok(Math.abs(nextDay.drawdownPercent - 4) < 1e-9, "high-water mark persists across UTC days");
});

test("durable baseline never silently initializes from a mid-day equity observation", async () => {
  const store = new DurableEquityBaselineStore({ db: memoryDb() });
  await store.migrate();
  await assert.rejects(() => store.observeEquity({ accountId: "practice-1", utcDay: "2026-12-08", equity: 9_500, observedAt: stamp }), /risk_day_baseline_missing/);
});


test("baseline store requires transaction support for crash-safe writes", () => {
  assert.throws(() => new DurableEquityBaselineStore({ db: { exec: async () => {}, run: async () => {}, get: async () => {} } }), /transactional_database_required/);
});

test("concurrent equity observations preserve the maximum high-water value", async () => {
  const db = memoryDb();
  const store = new DurableEquityBaselineStore({ db });
  await store.migrate();
  await store.establishDayBaseline({ accountId: "practice-2", utcDay: "2026-12-08", dayStartEquity: 10_000, observedAt: stamp });
  const equities = [10_500, 9_800, 12_000, 11_000, 10_200, 15_000, 13_000];
  await Promise.all(equities.map(equity => store.observeEquity({ accountId: "practice-2", utcDay: "2026-12-08", equity, observedAt: stamp })));
  const row = await db.get("SELECT high_water_equity FROM ai_core_equity_high_water", "practice-2");
  assert.equal(Number(row.high_water_equity), 15_000);
});

test("a competing baseline cannot replace the first persisted UTC-day baseline", async () => {
  const db = memoryDb();
  const store = new DurableEquityBaselineStore({ db });
  await store.migrate();
  await store.establishDayBaseline({ accountId: "practice-3", utcDay: "2026-12-08", dayStartEquity: 10_000, observedAt: stamp });
  await store.establishDayBaseline({ accountId: "practice-3", utcDay: "2026-12-08", dayStartEquity: 20_000, observedAt: stamp });
  const baseline = await db.get("SELECT day_start_equity FROM ai_core_equity_risk_baselines", "practice-3", "2026-12-08");
  const peak = await db.get("SELECT high_water_equity FROM ai_core_equity_high_water", "practice-3");
  assert.equal(Number(baseline.day_start_equity), 10_000);
  assert.equal(Number(peak.high_water_equity), 10_000);
});

test("SQLite transaction preserves risk baselines across store instances and restarts", async () => {
  const { DatabaseSync } = require("node:sqlite");
  const raw = new DatabaseSync(":memory:");
  const db = {
    async exec(sql) { raw.exec(sql); },
    async run(sql, ...args) {
      const result = raw.prepare(sql).run(...args);
      return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
    },
    async get(sql, ...args) { return raw.prepare(sql).get(...args) ?? null; },
    async transaction(fn) {
      raw.exec("BEGIN IMMEDIATE");
      const tx = {
        async run(sql, ...args) {
          const result = raw.prepare(sql).run(...args);
          return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
        },
        async get(sql, ...args) { return raw.prepare(sql).get(...args) ?? null; },
      };
      try { const result = await fn(tx); raw.exec("COMMIT"); return result; }
      catch (error) { raw.exec("ROLLBACK"); throw error; }
    },
  };
  try {
    const firstStore = new DurableEquityBaselineStore({ db });
    await firstStore.migrate();
    await firstStore.establishDayBaseline({ accountId: "sqlite-practice", utcDay: "2026-12-08", dayStartEquity: 10_000, observedAt: stamp });
    await Promise.all([
      firstStore.observeEquity({ accountId: "sqlite-practice", utcDay: "2026-12-08", equity: 12_000, observedAt: stamp }),
      firstStore.observeEquity({ accountId: "sqlite-practice", utcDay: "2026-12-08", equity: 11_000, observedAt: stamp }),
    ]);
    const restartedStore = new DurableEquityBaselineStore({ db });
    await restartedStore.migrate();
    const result = await restartedStore.observeEquity({ accountId: "sqlite-practice", utcDay: "2026-12-08", equity: 10_000, observedAt: stamp });
    assert.equal(result.dayStartEquity, 10_000);
    assert.equal(result.highWaterEquity, 12_000);
    assert.ok(Math.abs(result.drawdownPercent - (2_000 / 12_000 * 100)) < 1e-9);
  } finally {
    raw.close();
  }
});
