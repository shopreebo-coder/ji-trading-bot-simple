"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { KnowledgeManager } = require("../../managers/KnowledgeManager");

function makeManager(rows) {
  const calls = [];
  const db = { async all(sql, ...args) { calls.push({ sql, args }); return rows; } };
  const manager = new KnowledgeManager({ db, provenance: { runId: "test", buildId: "test", configHash: "test" } });
  return { manager, calls };
}

test("AI Core Knowledge Layer learns from its own persisted Live close experiences", async () => {
  const rows = [
    { source_event_id: "e1", event_type: "trade_open", signal_id: "s1", symbol: "EUR_USD", occurred_at: "2026-12-29T10:00:00Z", payload: JSON.stringify({ tradeId: "t1", side: "BUY" }), content_hash: "h1" },
    { source_event_id: "e2", event_type: "trade_close", signal_id: "s1", symbol: "EUR_USD", occurred_at: "2026-12-29T10:05:00Z", payload: JSON.stringify({ tradeId: "t1", realizedProfitPips: 2.5, synthetic: false }), content_hash: "h2" },
    { source_event_id: "e3", event_type: "trade_close", signal_id: "s2", symbol: "GBP_USD", occurred_at: "2026-12-29T11:05:00Z", payload: JSON.stringify({ tradeId: "t2", realizedProfitPips: -1.0, synthetic: false }), content_hash: "h3" },
    { source_event_id: "e4", event_type: "trade_close", signal_id: "s3", symbol: "GBP_USD", occurred_at: "2026-12-29T12:05:00Z", payload: JSON.stringify({ tradeId: "t3", realizedProfitPips: 90, synthetic: true }), content_hash: "h4" },
  ];
  const { manager, calls } = makeManager(rows);
  const built = await manager._buildLiveTradeExperience();
  assert.equal(built.content.source, "ai_core_trade_experiences");
  assert.equal(built.content.legacyShadowImported, false);
  assert.equal(built.content.resolvedLiveTrades, 2);
  assert.equal(built.content.wins, 1);
  assert.equal(built.content.losses, 1);
  assert.equal(built.content.realizedPips, 1.5);
  assert.equal(built.content.bySymbol.EUR_USD.closedTrades, 1);
  assert.equal(built.content.bySymbol.GBP_USD.closedTrades, 1);
  assert.equal(built.content.boundaries.firstEntryDoesNotRequireHistoricalSample, true);
  assert.match(calls[0].sql, /FROM ai_core_trade_experiences/);
  assert.doesNotMatch(calls[0].sql, /shadow_/i);
});

test("empty clean database yields no fabricated experience artifact", async () => {
  const { manager } = makeManager([]);
  assert.equal(await manager._buildLiveTradeExperience(), null);
});
