'use strict';

// Bounded, read-only access to the existing FOREX ENGINE PRO telemetry table.
// The reader never writes, changes schema, or calls the broker.
const ALLOWED_EVENT_TYPES = Object.freeze([
  'trade_open', 'trade_close', 'trade_forensics', 'trade_state_snapshot',
  'break_even', 'mfe_floor_set', 'time_exit_telemetry',
  'cooperative_exit_processed', 'trade_open_confirmed', 'trade_close_confirmed'
]);
const ALLOWED_FIELDS = Object.freeze([
  'signalId', 'signal_id', 'trade_id', 'tradeId', 'symbol', 'side', 'session', 'timestamp', 'ts',
  'profitPips', 'pips', 'outcome', 'reason', 'duration', 'minutesOpen', 'mfe', 'mae', 'peak',
  'exitEfficiency', 'retainedProfitPercent', 'entryEfficiencyPips', 'timeToProfit', 'timeToDd',
  'beTime', 'mfe30', 'mfe60', 'mfe120', 'mfeCapturedPct', 'profitGivenBackPips',
  'reachedPlusTwo', 'instantAdverse', 'entryEff2min', 'closeSession', 'entryGate', 'passCount',
  'm1TrendAtEntry', 'm5TrendAtEntry', 'm1CloseAtEntry', 'units', 'risk', 'stopLossPips', 'takeProfitPips',
  'spread', 'spreadPips', 'atrPips', 'emaDistance', 'candleStrength', 'trendBucket', 'volatilityBucket',
  'fingerprint', 'synthetic', 'captureMethod', 'oandaTradeId', 'entryPrice', 'exitPrice', 'tradeId'
]);

function parsePayload(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' ? parsed : {}; }
    catch (_) { return {}; }
  }
  return {};
}
function projectPayload(payload) {
  const out = {};
  for (const key of ALLOWED_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) out[key] = payload[key];
  }
  return out;
}

function createForexEngineReader(db) {
  if (!db || typeof db.all !== 'function') throw new Error('read_only_database_adapter_required');
  return {
    async readEvents({ types = ['trade_open', 'trade_close', 'trade_forensics'], limit = 100, afterId = 0 } = {}) {
      if (!Array.isArray(types) || !types.length || types.length > ALLOWED_EVENT_TYPES.length ||
          types.some(type => !ALLOWED_EVENT_TYPES.includes(type))) throw new Error('event_type_not_allowlisted');
      const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(200, limit)) : 100;
      const safeAfterId = Number.isSafeInteger(afterId) && afterId >= 0 ? afterId : 0;
      const placeholders = types.map(() => '?').join(',');
      const rows = await db.all(
        `SELECT id, ts, bot_id, type, symbol, data FROM events WHERE type IN (${placeholders}) AND id > ? ORDER BY id ASC LIMIT ?`,
        ...types, safeAfterId, safeLimit
      );
      return (rows || []).map(row => ({
        id: row.id, ts: row.ts, botId: row.bot_id, type: row.type,
        symbol: row.symbol || null, data: projectPayload(parsePayload(row.data))
      }));
    }
  };
}
module.exports = { createForexEngineReader, ALLOWED_EVENT_TYPES, ALLOWED_FIELDS };
