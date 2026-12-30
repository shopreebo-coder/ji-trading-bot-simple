'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLiveExperienceIngestor, normalizeExperience } = require('../integrations/live-experience-ingestor');

test('normalizes realized close result separately from MFE/MAE and preserves missing values', () => {
  const result = normalizeExperience({ type: 'trade_close', symbol: 'EUR_USD', data: { profitPips: 2.4, mfe: 8.1, mae: -1.2, exitEfficiency: 29.6, beTime: null } });
  assert.equal(result.payload.realizedProfitPips, 2.4);
  assert.equal(result.payload.mfe, 8.1);
  assert.equal(result.payload.mae, -1.2);
  assert.equal(result.payload.beTime, null);
  assert.equal(result.payload.forensicPips, null);
});

test('ingests allowlisted live events and deduplicates by immutable source event id', async () => {
  const events = [
    { id: 10, ts: '2026-12-01T10:00:00Z', type: 'trade_open', symbol: 'EUR_USD', data: { signalId: 's-1', side: 'buy' } },
    { id: 11, ts: '2026-12-01T10:15:00Z', type: 'trade_close', symbol: 'EUR_USD', data: { signalId: 's-1', profitPips: 3.5, mfe: 7.2, mae: -0.8 } }
  ];
  const engineReader = { async readEvents(args) { assert.deepEqual(args.types, ['trade_open', 'trade_close', 'trade_forensics']); return events.filter(event => event.id > args.afterId).slice(0, args.limit); } };
  const seen = new Map();
  const store = { async getLatestTradeExperienceSourceRowId() { return Math.max(0, ...[...seen.values()].map(value => value.sourceEventRowId)); }, async recordTradeExperience(record) { const inserted = !seen.has(record.sourceEventId); seen.set(record.sourceEventId, record); return { inserted }; } };
  const ingestor = createLiveExperienceIngestor({ engineReader, store });
  const first = await ingestor.sync();
  const second = await ingestor.sync();
  assert.deepEqual({ read: first.read, inserted: first.inserted, duplicates: first.duplicates, hasMore: first.hasMore }, { read: 2, inserted: 2, duplicates: 0, hasMore: false });
  assert.deepEqual({ read: second.read, inserted: second.inserted, duplicates: second.duplicates }, { read: 0, inserted: 0, duplicates: 0 });
  assert.equal(seen.get('forex-engine:11').payload.realizedProfitPips, 3.5);
  assert.equal(seen.get('forex-engine:11').payload.mfe, 7.2);
  assert.equal(seen.get('forex-engine:11').sourceEventRowId, 11);
});

test('ingestor requires read-only source and AI memory store', () => {
  assert.throws(() => createLiveExperienceIngestor({ engineReader: null, store: {} }), /engine_reader_required/);
  assert.throws(() => createLiveExperienceIngestor({ engineReader: { readEvents() {} }, store: {} }), /experience_store_required/);
});

test('catches up through bounded batches without skipping older source events', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({ id: index + 1, ts: `2026-12-01T10:0${index}:00Z`, type: 'trade_open', symbol: 'GBP_USD', data: { signalId: `s-${index + 1}` } }));
  const engineReader = { async readEvents({ afterId, limit }) { return events.filter(event => event.id > afterId).slice(0, limit); } };
  const seen = new Map();
  const store = {
    async getLatestTradeExperienceSourceRowId() { return Math.max(0, ...[...seen.values()].map(value => value.sourceEventRowId)); },
    async recordTradeExperience(record) { const inserted = !seen.has(record.sourceEventId); seen.set(record.sourceEventId, record); return { inserted }; }
  };
  const ingestor = createLiveExperienceIngestor({ engineReader, store });
  const first = await ingestor.sync({ limit: 2, maxBatches: 2 });
  assert.equal(first.read, 4);
  assert.equal(first.inserted, 4);
  assert.equal(first.hasMore, true);
  const second = await ingestor.sync({ limit: 2, maxBatches: 2 });
  assert.equal(second.read, 1);
  assert.equal(second.inserted, 1);
  assert.equal(second.hasMore, false);
  assert.equal(seen.size, 5);
});
