"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildLiveSnapshot, finiteOrNull, normalizeTrades } = require("../integrations/live-telemetry-adapter");

const now = "2026-12-05T09:00:00.000Z";
test("maps the actual keyed live.openTrades shape without granting execution", () => {
  const result = buildLiveSnapshot({
    botStatus: "running", dailyTrades: 4, lastSeen: now,
    openTrades: { EUR_USD: { symbol: "EUR_USD", side: "buy", pips: 2.4, peak: 5.1, breakEven: true, entryTime: "2026-12-05T08:30:00.000Z" } },
  }, { observedAt: now });
  assert.equal(result.readOnly, true);
  assert.equal(result.executionEnabled, false);
  assert.equal(result.telemetry.isStale, false);
  assert.equal(result.positions[0].side, "BUY");
  assert.equal(result.positions[0].minutesOpen, 30);
  assert.equal(result.positions[0].dataQuality.mae, false);
  assert.match(result.snapshotHash, /^[a-f0-9]{64}$/);
});
test("also accepts the array shape returned by GET /api/live", () => {
  const result = buildLiveSnapshot({ openTrades: [{ symbol: "GBP_USD", side: "sell", pips: "-1.2", peak: "3" }] }, { observedAt: now });
  assert.equal(result.openPositionCount, 1);
  assert.equal(result.positions[0].symbol, "GBP_USD");
  assert.equal(result.positions[0].currentPips, -1.2);
});
test("missing and invalid numeric values remain null, never fabricated zero", () => {
  assert.equal(finiteOrNull(undefined), null);
  assert.equal(finiteOrNull(null), null);
  assert.equal(finiteOrNull(""), null);
  assert.equal(finiteOrNull("not-a-number"), null);
  const result = buildLiveSnapshot({ openTrades: { X: { pips: null, peak: "bad" } } }, { observedAt: now });
  assert.equal(result.positions[0].currentPips, null);
  assert.equal(result.positions[0].peakPips, null);
});
test("marks missing or old lastSeen as stale and adds a limitation", () => {
  const missing = buildLiveSnapshot({}, { observedAt: now });
  assert.equal(missing.telemetry.isStale, true);
  assert.ok(missing.limitations.some(x => x.includes("stale")));
  const old = buildLiveSnapshot({ lastSeen: "2026-12-05T08:00:00.000Z" }, { observedAt: now, staleAfterMs: 1000 });
  assert.equal(old.telemetry.isStale, true);
});
test("normalizes unsupported openTrades input to an empty collection", () => {
  assert.deepEqual(normalizeTrades(null), []);
  assert.deepEqual(normalizeTrades("bad"), []);
});
