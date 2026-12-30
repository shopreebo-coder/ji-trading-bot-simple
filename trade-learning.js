'use strict';
const { summarizeClosedTrades } = require('./trade-performance');
const { reconstructTradeExperiences } = require('./trade-experience');

const MIN_PATTERN_SAMPLE = 20;
function clean(value) {
  if (value === null || value === undefined || value === '') return 'UNKNOWN';
  return String(value).slice(0, 80);
}
function analyzeTradePatterns(events, { minSample = MIN_PATTERN_SAMPLE, includeSynthetic = false } = {}) {
  const safeMin = Number.isInteger(minSample) ? Math.max(5, Math.min(100, minSample)) : MIN_PATTERN_SAMPLE;
  const rows = Array.isArray(events) ? events : [];
  const reconstructed = reconstructTradeExperiences(rows);
  const groups = new Map();
  for (const trade of reconstructed.trades) {
    if (!includeSynthetic && trade.synthetic) continue;
    if (trade.realizedProfitPips === null || trade.realizedProfitPips === undefined || trade.realizedProfitPips === '') continue;
    const keyParts = [clean(trade.symbol), clean(trade.session), clean(trade.side)];
    const key = keyParts.join('|');
    if (!groups.has(key)) groups.set(key, { symbol: keyParts[0], session: keyParts[1], side: keyParts[2], rows: [] });
    groups.get(key).rows.push({ eventType: 'trade_close', symbol: trade.symbol, payload: {
      realizedProfitPips: trade.realizedProfitPips, synthetic: trade.synthetic,
      exitEfficiency: trade.exit.exitEfficiency, retainedProfitPercent: trade.exit.retainedProfitPercent,
      profitGivenBackPips: trade.exit.profitGivenBackPips
    }});
  }
  const patterns = [...groups.values()].map(group => {
    const report = summarizeClosedTrades(group.rows, { includeSynthetic });
    const n = report.sample.closedTradesWithRealizedResult;
    return {
      dimensions: { symbol: group.symbol, session: group.session, side: group.side },
      sample: n,
      realized: report.realized,
      exitObservations: report.exitObservations,
      evidence: {
        level: n >= safeMin ? 'REVIEWABLE_OBSERVATIONAL_PATTERN' : 'INSUFFICIENT_PATTERN_SAMPLE',
        minimumSample: safeMin,
        note: n >= safeMin
          ? 'Powtarzalność zaobserwowana w danych Live; nie dowodzi przyczynowości ani przyszłej przewagi.'
          : 'Za mało zamkniętych transakcji w tej grupie, aby traktować wynik jako stabilny wzorzec.'
      }
    };
  }).sort((a, b) => b.sample - a.sample || a.dimensions.symbol.localeCompare(b.dimensions.symbol));
  return {
    schemaVersion: 'forex-ai-core.trade-learning.v2',
    source: 'correlated_persisted_live_trade_experience',
    sourceEvents: rows.length,
    correlatedClosedTrades: reconstructed.trades.length,
    unlinkedEventCount: reconstructed.unlinkedEventCount,
    ambiguousGroups: reconstructed.ambiguousGroups,
    patterns,
    boundaries: {
      usesRealizedClosePipsOnly: true,
      sideAndSessionJoinedFromRelatedEvents: true,
      syntheticClosesExcludedByDefault: !includeSynthetic,
      groupsBy: ['symbol', 'session', 'side'],
      noCausalClaims: true,
      noAutomaticStrategyChanges: true,
      executionAllowed: false
    }
  };
}
module.exports = { analyzeTradePatterns, MIN_PATTERN_SAMPLE };
