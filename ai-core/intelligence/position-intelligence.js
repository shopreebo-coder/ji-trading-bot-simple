'use strict';

const NUMERIC_FIELDS = [
  'pips','peak','mfe','mae','profitPips','duration','minutesOpen',
  'stopLossPips','takeProfitPips','risk','units','timeToProfit','timeToDd',
  'beTime','exitEfficiency','retainedProfitPercent','entryEfficiencyPips',
  'spread','atrPips','emaDistance','candleStrength','entryDistance'
];

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeTradeOpen(raw = {}) {
  const data = raw.data && typeof raw.data === 'object' ? raw.data : raw;
  const symbol = typeof data.symbol === 'string' ? data.symbol : null;
  const side = typeof data.side === 'string' ? data.side.toLowerCase() : null;
  const signalId = data.signalId || raw.signalId || null;
  const result = {
    eventType: 'trade_open',
    eventId: raw.id ?? data.eventId ?? null,
    timestamp: finiteOrNull(raw.ts ?? data.ts ?? data.timestamp),
    signalId,
    symbol,
    side,
    session: data.session ?? null,
    entry: {
      stopLossPips: finiteOrNull(data.stopLossPips),
      takeProfitPips: finiteOrNull(data.takeProfitPips),
      risk: finiteOrNull(data.risk),
      units: finiteOrNull(data.units),
      spread: finiteOrNull(data.spread),
      atrPips: finiteOrNull(data.atrPips),
      emaDistance: finiteOrNull(data.emaDistance),
      candleStrength: finiteOrNull(data.candleStrength),
      entryDistance: finiteOrNull(data.entryDistance),
      m1TrendAtEntry: data.m1TrendAtEntry ?? null,
      m5TrendAtEntry: data.m5TrendAtEntry ?? null,
      fingerprint: data.fingerprint ?? null
    },
    dataQuality: []
  };
  if (!symbol) result.dataQuality.push('missing_symbol');
  if (!['buy','sell'].includes(side)) result.dataQuality.push('unknown_side');
  if (!signalId) result.dataQuality.push('missing_signal_id');
  return result;
}

function normalizeTradeClose(raw = {}) {
  const data = raw.data && typeof raw.data === 'object' ? raw.data : raw;
  const out = {
    eventType: 'trade_close',
    eventId: raw.id ?? data.eventId ?? null,
    timestamp: finiteOrNull(raw.ts ?? data.ts ?? data.timestamp),
    signalId: data.signalId || raw.signalId || null,
    symbol: data.symbol ?? raw.symbol ?? null,
    side: data.side ?? null,
    close: {},
    dataQuality: []
  };
  for (const key of NUMERIC_FIELDS) out.close[key] = finiteOrNull(data[key]);
  out.close.reason = data.reason ?? null;
  out.close.outcome = data.outcome ?? null;
  if (out.close.mfe === null && out.close.peak !== null) out.close.mfe = out.close.peak;
  if (out.close.profitPips === null && out.close.pips !== null) out.close.profitPips = out.close.pips;
  if (out.close.duration === null && out.close.minutesOpen !== null) out.close.duration = out.close.minutesOpen;
  if (!out.symbol) out.dataQuality.push('missing_symbol');
  if (!out.signalId) out.dataQuality.push('missing_signal_id');
  return out;
}

function joinTradeEvents(opens = [], closes = []) {
  const normalizedOpens = opens.map(normalizeTradeOpen);
  const normalizedCloses = closes.map(normalizeTradeClose);
  const usedCloseIds = new Set();

  return normalizedOpens.map(open => {
    let candidates = normalizedCloses.filter(c => !usedCloseIds.has(c.eventId));
    let match = null;
    let matchMethod = null;

    if (open.signalId) {
      const exact = candidates.filter(c => c.signalId === open.signalId);
      if (exact.length === 1) { match = exact[0]; matchMethod = 'signal_id'; }
      else if (exact.length > 1) {
        match = exact.sort((a,b) => (a.timestamp ?? Infinity) - (b.timestamp ?? Infinity))[0];
        matchMethod = 'signal_id_multiple_candidates';
      }
    }

    if (!match && open.symbol && open.timestamp !== null) {
      const fallback = candidates.filter(c =>
        c.symbol === open.symbol && c.timestamp !== null && c.timestamp >= open.timestamp
      ).sort((a,b) => a.timestamp - b.timestamp);
      if (fallback.length === 1) { match = fallback[0]; matchMethod = 'symbol_time_unique'; }
      else if (fallback.length > 1) matchMethod = 'ambiguous_symbol_time';
    }

    if (match && match.eventId !== null) usedCloseIds.add(match.eventId);
    return {
      ...open,
      status: match ? 'CLOSED' : 'OPEN_OR_CLOSE_NOT_FOUND',
      close: match ? match.close : null,
      closeEventId: match?.eventId ?? null,
      matchMethod,
      dataQuality: [...open.dataQuality, ...(match?.dataQuality || []),
        ...(!match ? ['close_event_not_matched'] : []),
        ...(matchMethod === 'ambiguous_symbol_time' ? ['ambiguous_close_match'] : [])]
    };
  });
}

function analyzePosition(position, now = Date.now()) {
  const current = finiteOrNull(position?.pips);
  const mfe = finiteOrNull(position?.mfe ?? position?.peak);
  const mae = finiteOrNull(position?.mae);
  const ageMinutes = finiteOrNull(position?.minutesOpen) ??
    (finiteOrNull(position?.entryTime) !== null ? Math.max(0, (now - Number(position.entryTime)) / 60000) : null);

  const missing = [];
  if (current === null) missing.push('current_pips');
  if (mfe === null) missing.push('mfe');
  if (mae === null) missing.push('mae');
  if (ageMinutes === null) missing.push('position_age');

  let retainedProfitPercent = null;
  if (mfe !== null && mfe > 0 && current !== null) {
    retainedProfitPercent = Number((current / mfe * 100).toFixed(2));
  }

  let givebackPips = null;
  if (mfe !== null && current !== null) givebackPips = Number((mfe - current).toFixed(2));

  const riskRewardObserved = (mae !== null && mae < 0 && mfe !== null)
    ? Number((mfe / Math.abs(mae)).toFixed(3)) : null;

  const facts = {
    symbol: position?.symbol ?? null,
    side: position?.side ?? null,
    currentPips: current,
    mfePips: mfe,
    maePips: mae,
    ageMinutes: ageMinutes === null ? null : Number(ageMinutes.toFixed(2)),
    givebackPips,
    retainedProfitPercent,
    observedMfeMaeRatio: riskRewardObserved,
    breakEven: position?.breakEven ?? null,
    stopLossDistancePips: finiteOrNull(position?.stopLossDistance ?? position?.slDistancePips),
    stopLossPips: finiteOrNull(position?.stopLossPips),
    takeProfitPips: finiteOrNull(position?.takeProfitPips),
    units: finiteOrNull(position?.units),
    tradeId: position?.tradeId ?? position?.id ?? null,
    signalId: position?.signalId ?? null
  };

  return {
    schemaVersion: 'position-analysis.v1',
    mode: 'OBSERVATION_ONLY',
    facts,
    dataCompleteness: {
      complete: missing.length === 0,
      missingFields: missing
    },
    interpretation: {
      profitGivebackObserved: givebackPips !== null && givebackPips > 0,
      profitableNow: current !== null ? current > 0 : null,
      noTradeAction: true
    },
    disclaimer: 'Descriptive telemetry only. No market forecast, trade instruction, or execution authority.'
  };
}

module.exports = { normalizeTradeOpen, normalizeTradeClose, joinTradeEvents, analyzePosition };
