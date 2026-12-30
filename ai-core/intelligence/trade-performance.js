'use strict';

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function summarizeClosedTrades(events, { includeSynthetic = false } = {}) {
  const closes = (Array.isArray(events) ? events : []).filter(event => {
    if (event?.eventType !== 'trade_close') return false;
    const payload = event.payload || {};
    if (!includeSynthetic && payload.synthetic === true) return false;
    return finite(payload.realizedProfitPips) !== null;
  });
  const values = closes.map(event => finite(event.payload.realizedProfitPips));
  const wins = values.filter(value => value > 0);
  const losses = values.filter(value => value < 0);
  const flats = values.filter(value => value === 0);
  const sum = list => list.reduce((total, value) => total + value, 0);
  const grossProfit = sum(wins);
  const grossLossAbs = Math.abs(sum(losses));
  const avg = list => list.length ? sum(list) / list.length : null;
  const exitEfficiency = closes.map(event => finite(event.payload.exitEfficiency)).filter(value => value !== null);
  const retained = closes.map(event => finite(event.payload.retainedProfitPercent)).filter(value => value !== null);
  const giveback = closes.map(event => finite(event.payload.profitGivenBackPips)).filter(value => value !== null);
  const syntheticExcluded = (Array.isArray(events) ? events : []).filter(event => event?.eventType === 'trade_close' && event.payload?.synthetic === true).length;
  const n = values.length;
  return {
    schemaVersion: 'forex-ai-core.trade-performance.v1',
    sample: {
      closedTradesWithRealizedResult: n,
      wins: wins.length,
      losses: losses.length,
      breakeven: flats.length,
      syntheticClosesExcluded: includeSynthetic ? 0 : syntheticExcluded,
      missingRealizedResultExcluded: (Array.isArray(events) ? events : []).filter(event => event?.eventType === 'trade_close' && finite(event.payload?.realizedProfitPips) === null).length
    },
    realized: {
      netPips: n ? sum(values) : null,
      expectancyPipsPerTrade: avg(values),
      winRate: n ? wins.length / n : null,
      averageWinPips: avg(wins),
      averageLossPips: avg(losses),
      grossProfitPips: n ? grossProfit : null,
      grossLossPips: n ? -grossLossAbs : null,
      profitFactor: grossLossAbs > 0 ? grossProfit / grossLossAbs : null
    },
    exitObservations: {
      meanRecordedExitEfficiency: avg(exitEfficiency),
      meanRecordedRetainedProfitPercent: avg(retained),
      meanRecordedProfitGivenBackPips: avg(giveback),
      tradesWithExitEfficiency: exitEfficiency.length,
      tradesWithRetainedProfit: retained.length,
      tradesWithProfitGiveback: giveback.length
    },
    evidence: {
      level: n < 30 ? 'EXPLORATORY_INSUFFICIENT_SAMPLE' : n < 100 ? 'PRELIMINARY_SAMPLE' : 'LARGER_OBSERVATIONAL_SAMPLE',
      minimumSuggestedForExploratoryReview: 30,
      note: 'Observational summary only. Not proof of a durable edge, causality, or future performance.'
    },
    boundaries: {
      realizedResultsUseOnlyTradeCloseProfitPips: true,
      mfeMaeAreNotSubstitutedForRealizedResults: true,
      syntheticClosesIncluded: includeSynthetic,
      executionAllowed: false
    }
  };
}

function groupPerformanceBySymbol(events, options = {}) {
  const groups = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    const symbol = event?.symbol || 'UNKNOWN';
    if (!groups.has(symbol)) groups.set(symbol, []);
    groups.get(symbol).push(event);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([symbol, rows]) => ({
    symbol,
    ...summarizeClosedTrades(rows, options)
  }));
}

module.exports = { summarizeClosedTrades, groupPerformanceBySymbol };
