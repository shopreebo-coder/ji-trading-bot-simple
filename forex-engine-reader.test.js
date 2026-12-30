'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createForexEngineReader } = require('../integrations/forex-engine-reader');

test('reader returns bounded, projected, chronological telemetry without writes', async () => {
  let querySeen = null;
  const db = { async all(sql, ...params) {
    querySeen = { sql, params };
    return [
      { id: 1, ts: '2026-01-01T00:00:00Z', bot_id: 'BotA', type: 'trade_open', symbol: 'EUR_USD', data: JSON.stringify({ signalId: 's1', side: 'buy', units: 100, secret: 'must-not-leak' }) },
      { id: 2, ts: '2026-01-02T00:00:00Z', bot_id: 'BotA', type: 'trade_close', symbol: 'EUR_USD', data: JSON.stringify({ signalId: 's1', profitPips: 3.2, mfe: 5, apiKey: 'must-not-leak' }) }
    ];
  } };
  const reader = createForexEngineReader(db);
  const rows = await reader.readEvents({ types: ['trade_open', 'trade_close'], limit: 500 });
  assert.deepEqual(rows.map(row => row.type), ['trade_open', 'trade_close']);
  assert.equal(rows[1].data.profitPips, 3.2);
  assert.equal(rows[1].data.apiKey, undefined);
  assert.equal(rows[0].data.secret, undefined);
  assert.match(querySeen.sql, /id > \?/);
  assert.match(querySeen.sql, /ORDER BY id ASC LIMIT \?/);
  assert.equal(querySeen.params.at(-2), 0);
  assert.equal(querySeen.params.at(-1), 200);
});

test('reader rejects unapproved event types', async () => {
  const reader = createForexEngineReader({ all: async () => [] });
  await assert.rejects(() => reader.readEvents({ types: ['system_startup'] }), /event_type_not_allowlisted/);
});

test('reader rejects missing database adapter', () => {
  assert.throws(() => createForexEngineReader(null), /read_only_database_adapter_required/);
});
