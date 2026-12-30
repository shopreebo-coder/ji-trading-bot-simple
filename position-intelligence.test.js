'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeTradeOpen, normalizeTradeClose, joinTradeEvents, analyzePosition } =
  require('../intelligence/position-intelligence');
const { buildPositionIntelligenceSnapshot } = require('../integrations/forex-engine-events');

test('normalizes actual trade_open fields from engine payload', () => {
  const o = normalizeTradeOpen({ ts: 100, data: {
    signalId: 's1', symbol: 'EUR_USD', side: 'buy', stopLossPips: 12,
    takeProfitPips: 20, risk: 0.01, units: 1000, spread: 0.8, atrPips: 5
  }});
  assert.equal(o.signalId, 's1');
  assert.equal(o.entry.units, 1000);
  assert.equal(o.entry.atrPips, 5);
});

test('normalizes actual trade_close MFE/MAE and outcome fields', () => {
  const c = normalizeTradeClose({ ts: 200, data: {
    signalId: 's1', symbol: 'EUR_USD', profitPips: 4.2, mfe: 9.1, mae: -3.2,
    duration: 14, outcome: 'WIN', exitEfficiency: 46.2
  }});
  assert.equal(c.close.mfe, 9.1);
  assert.equal(c.close.mae, -3.2);
  assert.equal(c.close.profitPips, 4.2);
});

test('joins using signalId before symbol/time fallback', () => {
  const rows = joinTradeEvents(
    [{ ts: 100, data: { signalId:'id-2', symbol:'EUR_USD', side:'buy' }}],
    [{ id: 9, ts: 300, data: { signalId:'id-2', symbol:'EUR_USD', profitPips:2, mfe:4, mae:-1 }}]
  );
  assert.equal(rows[0].status, 'CLOSED');
  assert.equal(rows[0].matchMethod, 'signal_id');
  assert.equal(rows[0].close.profitPips, 2);
});

test('does not falsely match ambiguous symbol/time events', () => {
  const rows = joinTradeEvents(
    [{ ts: 100, data: { symbol:'EUR_USD', side:'buy' }}],
    [
      { id: 1, ts: 200, data: { symbol:'EUR_USD', profitPips:1 }},
      { id: 2, ts: 300, data: { symbol:'EUR_USD', profitPips:2 }}
    ]
  );
  assert.equal(rows[0].status, 'OPEN_OR_CLOSE_NOT_FOUND');
  assert.ok(rows[0].dataQuality.includes('ambiguous_close_match'));
});

test('analyzes current position without inventing missing values', () => {
  const a = analyzePosition({ symbol:'GBP_USD', side:'sell', pips:3, peak:8, mae:-2, minutesOpen:5 });
  assert.equal(a.facts.givebackPips, 5);
  assert.equal(a.facts.retainedProfitPercent, 37.5);
  assert.equal(a.dataCompleteness.complete, true);
  assert.equal(a.mode, 'OBSERVATION_ONLY');
});

test('marks incomplete live data instead of defaulting missing MAE to zero', () => {
  const a = analyzePosition({ symbol:'USD_JPY', side:'buy', pips:1, peak:2 });
  assert.equal(a.facts.maePips, null);
  assert.ok(a.dataCompleteness.missingFields.includes('mae'));
});

test('builds snapshot from /api/live shape and event rows', () => {
  const snapshot = buildPositionIntelligenceSnapshot({
    live: { botStatus:'running', dailyTrades:3, openTrades:[{symbol:'EUR_USD',side:'buy',pips:1,peak:2,mae:-1,minutesOpen:4}] },
    tradeOpenEvents: [], tradeCloseEvents: [], now: 1000
  });
  assert.equal(snapshot.positions.length, 1);
  assert.equal(snapshot.source.liveStatus, 'running');
  assert.equal(snapshot.dataQuality.openPositionCount, 1);
});
