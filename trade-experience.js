'use strict';

function usable(value) {
  return value !== null && value !== undefined && value !== '';
}
function eventKey(event) {
  const payload = event?.payload || {};
  const tradeId = payload.tradeId || event.tradeId || payload.oandaTradeId;
  if (usable(tradeId)) return `trade:${String(tradeId)}`;
  const signalId = event?.signalId || payload.signalId || payload.signal_id;
  if (usable(signalId)) return `signal:${String(event.symbol || 'UNKNOWN')}:${String(signalId)}`;
  return null;
}

// Joins open/forensic/close facts only when a stable trade or signal identifier exists.
// Multiple close events on one key are kept separate rather than silently collapsed.
function reconstructTradeExperiences(events) {
  const rows = Array.isArray(events) ? events : [];
  const buckets = new Map();
  const unlinked = [];
  const trades = [];
  const ambiguous = [];
  for (const event of rows) {
    if (!['trade_open', 'trade_forensics', 'trade_close'].includes(event?.eventType)) continue;
    const key = eventKey(event);
    if (!key) {
      unlinked.push(event);
      if (event.eventType === 'trade_close') trades.push(buildTrade(null, [event], event, false));
      continue;
    }
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(event);
  }
  for (const [key, group] of buckets) {
    const closes = group.filter(row => row.eventType === 'trade_close');
    if (closes.length > 1) {
      ambiguous.push({ key, reason: 'multiple_close_events_for_identifier', eventCount: group.length, closeCount: closes.length });
      for (const close of closes) trades.push(buildTrade(key, group.filter(row => row === close || row.eventType !== 'trade_close'), close, true));
      continue;
    }
    if (!closes.length) continue;
    trades.push(buildTrade(key, group, closes[0], false));
  }
  return {
    schemaVersion: 'forex-ai-core.trade-experience.v1',
    trades,
    unlinkedEventCount: unlinked.length,
    ambiguousGroups: ambiguous,
    boundaries: { joinedOnlyByStableIdentifier: true, ambiguousGroupsFlagged: true, realizedResultSource: 'trade_close.profitPips', mfeMaeAreContextOnly: true, executionAllowed: false }
  };
}

function buildTrade(key, group, close, ambiguous) {
  const open = group.find(row => row.eventType === 'trade_open') || null;
  const forensic = group.find(row => row.eventType === 'trade_forensics') || null;
  const closePayload = close.payload || {};
  const openPayload = open?.payload || {};
  const forensicPayload = forensic?.payload || {};
  const first = (...values) => values.find(usable) ?? null;
  return {
    correlationKey: key,
    tradeId: first(closePayload.tradeId, openPayload.tradeId, forensicPayload.tradeId, close.tradeId, open?.tradeId),
    signalId: first(close.signalId, open?.signalId, forensic?.signalId, closePayload.signalId, openPayload.signalId),
    symbol: first(close.symbol, open?.symbol, forensic?.symbol),
    side: first(closePayload.side, forensicPayload.side, openPayload.side) || 'UNKNOWN',
    session: first(closePayload.session, forensicPayload.session, openPayload.session, closePayload.closeSession) || 'UNKNOWN',
    occurredAt: close.occurredAt || null,
    realizedProfitPips: closePayload.realizedProfitPips ?? null,
    synthetic: closePayload.synthetic === true,
    entry: {
      entryGate: first(openPayload.entryGate, forensicPayload.entryGate),
      passCount: first(openPayload.passCount, forensicPayload.passCount),
      spreadPips: first(openPayload.spreadPips, forensicPayload.spreadPips),
      atrPips: first(openPayload.atrPips, forensicPayload.atrPips),
      trendBucket: first(openPayload.trendBucket, forensicPayload.trendBucket),
      volatilityBucket: first(openPayload.volatilityBucket, forensicPayload.volatilityBucket)
    },
    excursion: {
      mfe: first(closePayload.mfe, forensicPayload.mfe, openPayload.mfe),
      mae: first(closePayload.mae, forensicPayload.mae, openPayload.mae),
      mfe30: first(closePayload.mfe30, forensicPayload.mfe30),
      mfe60: first(closePayload.mfe60, forensicPayload.mfe60),
      mfe120: first(closePayload.mfe120, forensicPayload.mfe120)
    },
    exit: {
      reason: first(closePayload.reason, forensicPayload.reason),
      exitEfficiency: first(closePayload.exitEfficiency, forensicPayload.exitEfficiency),
      retainedProfitPercent: first(closePayload.retainedProfitPercent, forensicPayload.retainedProfitPercent),
      profitGivenBackPips: first(closePayload.profitGivenBackPips, forensicPayload.profitGivenBackPips),
      durationMinutes: first(closePayload.durationMinutes, closePayload.duration, forensicPayload.durationMinutes, forensicPayload.duration)
    },
    evidence: { hasOpen: Boolean(open), hasForensics: Boolean(forensic), hasClose: true, ambiguous, sideSource: closePayload.side ? 'trade_close' : forensicPayload.side ? 'trade_forensics' : openPayload.side ? 'trade_open' : 'missing' }
  };
}
module.exports = { reconstructTradeExperiences, eventKey };
