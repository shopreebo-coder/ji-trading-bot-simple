'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeClosedTrades, groupPerformanceBySymbol } = require('../intelligence/trade-performance');

const event = (eventType, realizedProfitPips, extra = {}) => ({
  eventType, symbol: extra.symbol || 'EUR_USD',
  payload: { realizedProfitPips, mfe: extra.mfe ?? null, mae: extra.mae ?? null, exitEfficiency: extra.exitEfficiency ?? null, retainedProfitPercent: extra.retainedProfitPercent ?? null, profitGivenBackPips: extra.profitGivenBackPips ?? null, synthetic: extra.synthetic === true }
});

test('performance uses realized close pips only and never substitutes MFE/MAE', () => {
  const report = summarizeClosedTrades([
    event('trade_open', null, { mfe: 99 }),
    event('trade_close', 4, { mfe: 10, mae: -2 }),
    event('trade_close', -2, { mfe: 7, mae: -5 }),
    event('trade_close', null, { mfe: 12, mae: -1 })
  ]);
  assert.equal(report.sample.closedTradesWithRealizedResult, 2);
  assert.equal(report.sample.missingRealizedResultExcluded, 1);
  assert.equal(report.realized.netPips, 2);
  assert.equal(report.realized.expectancyPipsPerTrade, 1);
  assert.equal(report.realized.winRate, 0.5);
  assert.equal(report.realized.profitFactor, 2);
  assert.equal(report.evidence.level, 'EXPLORATORY_INSUFFICIENT_SAMPLE');
});

test('synthetic closes are excluded by default and can be explicitly included', () => {
  const rows = [event('trade_close', 5), event('trade_close', -3, { synthetic: true })];
  const defaultReport = summarizeClosedTrades(rows);
  assert.equal(defaultReport.realized.netPips, 5);
  assert.equal(defaultReport.sample.syntheticClosesExcluded, 1);
  const inclusiveReport = summarizeClosedTrades(rows, { includeSynthetic: true });
  assert.equal(inclusiveReport.realized.netPips, 2);
  assert.equal(inclusiveReport.boundaries.syntheticClosesIncluded, true);
});

test('zero-loss sample does not report infinite profit factor', () => {
  const report = summarizeClosedTrades([event('trade_close', 2), event('trade_close', 0)]);
  assert.equal(report.realized.profitFactor, null);
  assert.equal(report.realized.winRate, 0.5);
});

test('groups results by symbol without mixing samples', () => {
  const groups = groupPerformanceBySymbol([event('trade_close', 3), event('trade_close', -1, { symbol: 'GBP_USD' })]);
  assert.equal(groups.length, 2);
  assert.equal(groups.find(item => item.symbol === 'EUR_USD').realized.netPips, 3);
  assert.equal(groups.find(item => item.symbol === 'GBP_USD').realized.netPips, -1);
});
