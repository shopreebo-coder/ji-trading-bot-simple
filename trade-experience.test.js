'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { reconstructTradeExperiences } = require('../intelligence/trade-experience');
const { analyzeTradePatterns } = require('../intelligence/trade-learning');

const row = (eventType, id, payload, symbol = 'EUR_USD') => ({ eventType, sourceEventId: String(id), signalId: payload.signalId || 'sig-1', symbol, occurredAt: `2026-12-0${id}T10:00:00Z`, payload });

test('joins open, forensic and close facts and recovers side without inventing realized result', () => {
  const result = reconstructTradeExperiences([
    row('trade_open', 1, { tradeId: 'T-1', side: 'BUY', session: 'LONDON', spreadPips: 0.8 }),
    row('trade_forensics', 2, { tradeId: 'T-1', side: 'BUY', mfe: 8, mae: -2 }),
    row('trade_close', 3, { tradeId: 'T-1', realizedProfitPips: 2.5, exitEfficiency: 0.31 })
  ]);
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0].side, 'BUY');
  assert.equal(result.trades[0].session, 'LONDON');
  assert.equal(result.trades[0].realizedProfitPips, 2.5);
  assert.equal(result.trades[0].excursion.mfe, 8);
  assert.equal(result.trades[0].evidence.sideSource, 'trade_forensics');
});

test('trade patterns use trade_close realized pips and recover side/session from linked forensic event', () => {
  const events = [
    row('trade_forensics', 1, { tradeId: 'T-1', side: 'BUY', session: 'LONDON' }),
    row('trade_close', 2, { tradeId: 'T-1', realizedProfitPips: 4 }),
    row('trade_forensics', 3, { tradeId: 'T-2', side: 'SELL', session: 'NEW_YORK' }),
    row('trade_close', 4, { tradeId: 'T-2', realizedProfitPips: -1 })
  ];
  const result = analyzeTradePatterns(events, { minSample: 5 });
  assert.equal(result.patterns.length, 2);
  assert.ok(result.patterns.some(p => p.dimensions.side === 'BUY' && p.dimensions.session === 'LONDON' && p.realized.netPips === 4));
  assert.ok(result.patterns.some(p => p.dimensions.side === 'SELL' && p.dimensions.session === 'NEW_YORK' && p.realized.netPips === -1));
});

test('does not join unidentifiable events and flags multiple close events', () => {
  const result = reconstructTradeExperiences([
    { eventType: 'trade_close', symbol: 'EUR_USD', payload: { realizedProfitPips: 1 } },
    row('trade_close', 1, { tradeId: 'T-2', realizedProfitPips: 2 }),
    row('trade_close', 2, { tradeId: 'T-2', realizedProfitPips: 3 })
  ]);
  assert.equal(result.unlinkedEventCount, 1);
  assert.equal(result.ambiguousGroups.length, 1);
  assert.equal(result.trades.length, 3);
  assert.equal(result.trades.filter(t => t.evidence.ambiguous).length, 2);
});
