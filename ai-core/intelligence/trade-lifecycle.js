'use strict';

const KNOWN_TYPES = new Set([
  'trade_open', 'trade_close', 'trade_state_snapshot', 'trade_forensics',
  'break_even', 'mfe_floor_set', 'time_exit_telemetry',
  'cooperative_exit_processed', 'trade_open_confirmed', 'trade_close_confirmed'
]);

function payloadOf(row = {}) {
  if (row.data && typeof row.data === 'object') return row.data;
  if (typeof row.data === 'string') {
    try { return JSON.parse(row.data); } catch (_) { return {}; }
  }
  return row;
}
function tsOf(row, data) {
  const raw = row.ts ?? data.ts ?? data.timestamp ?? row.timestamp ?? null;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : null;
}
function finite(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function normalizeEvent(row) {
  const d = payloadOf(row);
  const type = row.type || d.type || null;
  const ts = tsOf(row, d);
  return {
    id: row.id ?? d.eventId ?? null,
    type,
    ts,
    signalId: d.signalId ?? row.signalId ?? null,
    tradeId: d.tradeId ?? row.tradeId ?? null,
    symbol: d.symbol ?? row.symbol ?? null,
    side: d.side ?? null,
    data: d,
    recognized: KNOWN_TYPES.has(type),
    quality: [!type ? 'missing_event_type' : null, ts === null ? 'missing_timestamp' : null].filter(Boolean)
  };
}
function groupKey(e) {
  if (e.signalId) return `signal:${e.signalId}`;
  if (e.tradeId) return `trade:${e.tradeId}`;
  return null;
}
function buildTradeLifecycles(rows = []) {
  const events = rows.map(normalizeEvent).sort((a,b) => (a.ts ?? Infinity) - (b.ts ?? Infinity));
  const groups = new Map();
  const unlinked = [];
  for (const event of events) {
    const key = groupKey(event);
    if (!key) { unlinked.push(event); continue; }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(event);
  }
  const lifecycles = [];
  for (const [key, list] of groups) {
    const opens = list.filter(e => e.type === 'trade_open');
    const closes = list.filter(e => e.type === 'trade_close');
    const open = opens.length === 1 ? opens[0] : null;
    const close = closes.length === 1 ? closes[0] : null;
    const quality = [];
    if (opens.length !== 1) quality.push(opens.length ? 'multiple_open_events' : 'open_event_missing');
    if (closes.length > 1) quality.push('multiple_close_events');
    if (!close) quality.push('close_event_missing');
    if (list.some(e => e.quality.length)) quality.push('event_timestamp_or_type_incomplete');
    const first = list[0];
    const last = list[list.length - 1];
    const openData = open?.data || {};
    const closeData = close?.data || {};
    const milestones = list.filter(e => e.type !== 'trade_open' && e.type !== 'trade_close').map(e => ({
      type: e.type, timestamp: e.ts, eventId: e.id,
      action: e.data.action ?? e.data.advisoryAction ?? e.data.reason ?? null,
      liveAction: e.data.liveAction ?? null,
      pips: finite(e.data.pips), mfe: finite(e.data.mfe), mae: finite(e.data.mae),
      data: e.data
    }));
    const durationMs = open?.ts !== null && open?.ts !== undefined && close?.ts !== null && close?.ts !== undefined
      ? Math.max(0, close.ts - open.ts) : null;
    lifecycles.push({
      lifecycleId: key,
      signalId: first.signalId,
      tradeId: first.tradeId,
      symbol: open?.symbol ?? close?.symbol ?? first.symbol,
      side: open?.side ?? close?.side ?? first.side,
      status: close && open ? 'CLOSED' : open ? 'OPEN_OR_CLOSE_MISSING' : 'INCOMPLETE',
      openedAt: open?.ts ?? null,
      closedAt: close?.ts ?? null,
      durationMs,
      entry: open ? {
        units: finite(openData.units), risk: finite(openData.risk),
        stopLossPips: finite(openData.stopLossPips), takeProfitPips: finite(openData.takeProfitPips),
        spread: finite(openData.spread), atrPips: finite(openData.atrPips),
        session: openData.session ?? null, fingerprint: openData.fingerprint ?? openData.fp ?? null
      } : null,
      outcome: close ? {
        profitPips: finite(closeData.profitPips), mfe: finite(closeData.mfe ?? closeData.peak),
        mae: finite(closeData.mae), duration: finite(closeData.duration),
        reason: closeData.reason ?? null, outcome: closeData.outcome ?? null,
        exitEfficiency: finite(closeData.exitEfficiency), retainedProfitPercent: finite(closeData.retainedProfitPercent),
        timeToProfit: finite(closeData.timeToProfit), timeToDd: finite(closeData.timeToDd), beTime: finite(closeData.beTime)
      } : null,
      milestones,
      eventCount: list.length,
      quality: [...new Set(quality)]
    });
  }
  return {
    schemaVersion: 'forex-ai-core.trade-lifecycle.v1',
    generatedAt: new Date().toISOString(),
    lifecycles,
    unlinkedEvents: unlinked.map(e => ({ id:e.id, type:e.type, ts:e.ts, symbol:e.symbol, quality:e.quality })),
    summary: {
      total: lifecycles.length,
      closed: lifecycles.filter(x => x.status === 'CLOSED').length,
      incomplete: lifecycles.filter(x => x.status !== 'CLOSED').length,
      unlinkedEventCount: unlinked.length,
      unknownEventTypes: [...new Set(events.filter(e => !e.recognized && e.type).map(e => e.type))]
    },
    safety: { readOnly: true, executionAllowed: false, inferredTradeIds: false }
  };
}
module.exports = { normalizeEvent, buildTradeLifecycles };
