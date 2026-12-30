'use strict';
const { normalizeTradeOpen, normalizeTradeClose, joinTradeEvents, analyzePosition } =
  require('../intelligence/position-intelligence');

function buildPositionIntelligenceSnapshot({ live = {}, tradeOpenEvents = [], tradeCloseEvents = [], now = Date.now() } = {}) {
  const openTrades = Array.isArray(live.openTrades) ? live.openTrades : [];
  const positions = openTrades.map(p => analyzePosition(p, now));
  const tradeHistory = joinTradeEvents(tradeOpenEvents, tradeCloseEvents);

  return {
    schemaVersion: 'forex-ai-core.position-snapshot.v1',
    generatedAt: new Date(now).toISOString(),
    source: {
      liveEndpoint: '/api/live',
      historyEndpoint: '/api/events?type=trade_open|trade_close',
      liveStatus: live.botStatus ?? null,
      dailyTrades: Number.isFinite(Number(live.dailyTrades)) ? Number(live.dailyTrades) : null
    },
    positions,
    tradeHistory,
    dataQuality: {
      openPositionCount: positions.length,
      matchedClosedTrades: tradeHistory.filter(t => t.status === 'CLOSED').length,
      unmatchedTradeOpens: tradeHistory.filter(t => t.status !== 'CLOSED').length,
      note: 'Missing fields are retained as null; no values are inferred.'
    }
  };
}

module.exports = { buildPositionIntelligenceSnapshot };
