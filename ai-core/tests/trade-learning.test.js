'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeTradePatterns } = require('../intelligence/trade-learning');

function close(symbol, session, side, pips, extra = {}) {
  return { eventType: 'trade_close', symbol, payload: { session, side, realizedProfitPips: pips, synthetic: extra.synthetic === true, mfe: 99, mae: -99 } };
}
test('patterns compare symbol, session and side without mixing groups', () => {
  const rows = [close('EUR_USD', 'London', 'BUY', 4), close('EUR_USD', 'London', 'SELL', -2), close('GBP_USD', 'Asia', 'BUY', 3)];
  const report = analyzeTradePatterns(rows, { minSample: 5 });
  assert.equal(report.patterns.length, 3);
  assert.equal(report.patterns[0].realized.expectancyPipsPerTrade, 4);
  assert.equal(report.boundaries.executionAllowed, false);
});
test('small samples are not promoted to stable patterns', () => {
  const report = analyzeTradePatterns([close('EUR_USD', 'London', 'BUY', 2)], { minSample: 5 });
  assert.equal(report.patterns[0].evidence.level, 'INSUFFICIENT_PATTERN_SAMPLE');
});
test('synthetic closes are excluded and MFE/MAE are not used as realized results', () => {
  const report = analyzeTradePatterns([close('EUR_USD', 'London', 'BUY', 2), close('EUR_USD', 'London', 'BUY', -50, { synthetic: true })], { minSample: 5 });
  assert.equal(report.patterns[0].sample, 1);
  assert.equal(report.patterns[0].realized.netPips, 2);
});
