'use strict';
const crypto = require('node:crypto');

function stableHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeExperience(row) {
  const data = row?.data && typeof row.data === 'object' ? row.data : {};
  const signalId = data.signalId || data.signal_id || null;
  const tradeId = data.tradeId || data.trade_id || data.oandaTradeId || null;
  const symbol = row.symbol || data.symbol || null;
  const payload = {
    tradeId,
    side: data.side || null,
    session: data.session || null,
    outcome: data.outcome || null,
    reason: data.reason || null,
    // Realized close result. Never substitute MFE/MAE for this value.
    realizedProfitPips: row.type === 'trade_close' ? (finiteNumber(data.profitPips)) : null,
    forensicPips: row.type === 'trade_forensics' ? (finiteNumber(data.pips)) : null,
    mfe: finiteNumber(data.mfe),
    mae: finiteNumber(data.mae),
    exitEfficiency: finiteNumber(data.exitEfficiency),
    retainedProfitPercent: finiteNumber(data.retainedProfitPercent),
    profitGivenBackPips: finiteNumber(data.profitGivenBackPips),
    durationMinutes: finiteNumber(data.duration ?? data.minutesOpen),
    timeToProfit: finiteNumber(data.timeToProfit),
    timeToDd: finiteNumber(data.timeToDd),
    beTime: finiteNumber(data.beTime),
    mfe30: finiteNumber(data.mfe30),
    mfe60: finiteNumber(data.mfe60),
    mfe120: finiteNumber(data.mfe120),
    mfeCapturedPct: finiteNumber(data.mfeCapturedPct),
    reachedPlusTwo: typeof data.reachedPlusTwo === 'boolean' ? data.reachedPlusTwo : null,
    instantAdverse: typeof data.instantAdverse === 'boolean' ? data.instantAdverse : null,
    entryGate: data.entryGate || null,
    passCount: finiteNumber(data.passCount),
    synthetic: data.synthetic === true,
    captureMethod: data.captureMethod || null
  };
  return { signalId, tradeId, symbol, payload };
}

function createLiveExperienceIngestor({ engineReader, store }) {
  if (!engineReader || typeof engineReader.readEvents !== 'function') throw new Error('engine_reader_required');
  if (!store || typeof store.recordTradeExperience !== 'function') throw new Error('experience_store_required');
  return {
    async sync({ limit = 200, maxBatches = 5 } = {}) {
      const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(200, limit)) : 200;
      const safeBatches = Number.isInteger(maxBatches) ? Math.max(1, Math.min(5, maxBatches)) : 5;
      let afterId = typeof store.getLatestTradeExperienceSourceRowId === 'function' ? await store.getLatestTradeExperienceSourceRowId() : 0;
      let inserted = 0;
      let read = 0;
      const results = [];
      let hasMore = false;
      for (let batch = 0; batch < safeBatches; batch++) {
        const rows = await engineReader.readEvents({ types: ['trade_open', 'trade_close', 'trade_forensics'], limit: safeLimit, afterId });
        read += rows.length;
        for (const row of rows) {
        if (row?.id === undefined || row?.id === null) continue;
        const normalized = normalizeExperience(row);
        const sourceEventId = `forex-engine:${String(row.id)}`;
        const record = {
          sourceEventRowId: Number(row.id),
          sourceEventId,
          eventType: row.type,
          signalId: normalized.signalId,
          tradeId: normalized.tradeId,
          symbol: normalized.symbol,
          occurredAt: row.ts || null,
          payload: normalized.payload,
          contentHash: stableHash({ eventType: row.type, ts: row.ts, ...normalized })
        };
        const result = await store.recordTradeExperience(record);
        if (result.inserted) inserted++;
        results.push({ sourceEventId, inserted: result.inserted, eventType: row.type });
        afterId = Math.max(afterId, Number(row.id));
        }
        hasMore = rows.length === safeLimit;
        if (!hasMore) break;
      }
      return { read, inserted, duplicates: results.length - inserted, results, nextAfterId: afterId, hasMore, readOnlySource: true, executionAllowed: false };
    }
  };
}
module.exports = { createLiveExperienceIngestor, normalizeExperience };
