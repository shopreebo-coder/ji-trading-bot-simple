'use strict';

const VERSION = '1.0.0';
const finiteOrNull = (v) => v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round = (v, n = 4) => Number(v.toFixed(n));

function validateSnapshot(s = {}) {
  const errors = [];
  if (!s.tradeId && !s.signalId) errors.push('missing_trade_identity');
  if (!s.symbol) errors.push('missing_symbol');
  if (!['BUY', 'SELL', 'LONG', 'SHORT'].includes(String(s.side || '').toUpperCase())) errors.push('invalid_side');
  for (const k of ['unrealizedPnl', 'pips', 'mfePips', 'maePips', 'minutesOpen', 'atrPips', 'spreadPips']) {
    if (s[k] !== undefined && s[k] !== null && finiteOrNull(s[k]) === null) errors.push(`invalid_${k}`);
  }
  return { valid: errors.length === 0, errors };
}

function deriveMetrics(s) {
  const pips = finiteOrNull(s.pips);
  const mfe = finiteOrNull(s.mfePips);
  const mae = finiteOrNull(s.maePips);
  const giveback = pips === null || mfe === null ? null : Math.max(0, mfe - pips);
  const retainedPct = pips === null || mfe === null || mfe <= 0 ? null : clamp((pips / mfe) * 100, -1000, 100);
  const givebackPct = pips === null || mfe === null || mfe <= 0 ? null : clamp((giveback / mfe) * 100, 0, 1000);
  const spreadToAtr = finiteOrNull(s.spreadPips) === null || finiteOrNull(s.atrPips) === null || Number(s.atrPips) <= 0
    ? null : Number(s.spreadPips) / Number(s.atrPips);
  return { pips, mfePips: mfe, maePips: mae, givebackPips: giveback, retainedMfePct: retainedPct, givebackPct, spreadToAtr };
}

function buildExitAssessment(snapshot, options = {}) {
  const validation = validateSnapshot(snapshot);
  if (!validation.valid) return { schemaVersion: VERSION, status: 'INSUFFICIENT_DATA', errors: validation.errors, recommendation: null };
  const m = deriveMetrics(snapshot);
  const evidence = [];
  const missing = [];
  for (const k of ['pips', 'mfePips', 'maePips', 'minutesOpen', 'atrPips', 'spreadPips', 'momentumDeltaPips', 'liveStopLoss', 'liveTakeProfit']) {
    if (finiteOrNull(snapshot[k]) === null) missing.push(k);
  }
  let score = null;
  const components = {};
  if (m.pips !== null && m.mfePips !== null && m.mfePips > 0) {
    components.profitRetention = clamp(m.retainedMfePct, -100, 100);
    evidence.push(m.givebackPct >= 60 ? 'large_mfe_giveback' : m.givebackPct >= 35 ? 'material_mfe_giveback' : 'mfe_giveback_not_elevated');
  }
  const momentum = finiteOrNull(snapshot.momentumDeltaPips);
  if (momentum !== null) {
    components.momentum = momentum < -0.1 ? 20 : momentum < 0 ? 40 : momentum > 0.1 ? 85 : 60;
    evidence.push(momentum < -0.1 ? 'negative_momentum_delta' : 'momentum_not_strongly_negative');
  }
  const age = finiteOrNull(snapshot.minutesOpen);
  if (age !== null) components.age = clamp(100 - age * 1.5, 0, 100);
  const atr = finiteOrNull(snapshot.atrPips);
  if (atr !== null && atr > 0 && m.pips !== null) components.profitVsAtr = clamp(50 + (m.pips / atr) * 25, 0, 100);
  const weights = { profitRetention: 0.45, momentum: 0.30, age: 0.10, profitVsAtr: 0.15 };
  let weighted = 0, weightTotal = 0;
  for (const [k, v] of Object.entries(components)) { weighted += v * weights[k]; weightTotal += weights[k]; }
  if (weightTotal > 0) score = round(weighted / weightTotal, 2);

  let recommendation = 'INSUFFICIENT_EVIDENCE';
  if (score !== null) {
    if (score < 35) recommendation = 'REVIEW_EXIT';
    else if (score < 55) recommendation = 'REVIEW_PROTECTION';
    else recommendation = 'HOLD_FOR_REASSESSMENT';
  }
  // Missing essential live context reduces certainty; never silently synthesize missing values.
  const completeness = round((9 - missing.length) / 9, 3);
  const confidence = score === null ? null : round(clamp((weightTotal / 1) * completeness, 0, 1), 3);
  const result = {
    schemaVersion: VERSION,
    status: score === null ? 'INSUFFICIENT_DATA' : 'ADVISORY_ONLY',
    identity: { tradeId: snapshot.tradeId || null, signalId: snapshot.signalId || null, symbol: snapshot.symbol, side: String(snapshot.side).toUpperCase() },
    asOf: snapshot.asOf || null,
    metrics: m,
    components,
    score,
    confidence,
    missingFields: missing,
    evidence,
    recommendation,
    action: null,
    executionAllowed: false,
    requiresHumanApproval: true,
    approvalScope: null,
    notes: ['Advisory output only; no broker action is produced.', 'A recommendation is not a prediction or guarantee.', 'Existing Live Engine protection remains authoritative.'],
  };
  result.assessmentId = require('crypto').createHash('sha256').update(JSON.stringify(result)).digest('hex');
  return result;
}

function evaluatePairedOutcomes(records, { minimumSamples = 300, minimumImprovementPips = 0 } = {}) {
  const valid = (records || []).filter(r => r && r.validated === true && Number.isFinite(Number(r.liveExitPips)) && Number.isFinite(Number(r.aiCounterfactualExitPips)));
  if (!valid.length) return { status: 'INSUFFICIENT_EVIDENCE', sampleSize: 0, meanImprovementPips: null, readyForReview: false };
  const improvements = valid.map(r => Number(r.aiCounterfactualExitPips) - Number(r.liveExitPips));
  const mean = improvements.reduce((a,b) => a+b, 0) / improvements.length;
  const variance = improvements.reduce((a,b) => a + (b-mean)**2, 0) / improvements.length;
  const sd = Math.sqrt(variance);
  const standardError = sd / Math.sqrt(improvements.length);
  const lower95 = mean - 1.96 * standardError;
  const enough = valid.length >= minimumSamples;
  return {
    status: enough && lower95 > minimumImprovementPips ? 'EVIDENCE_THRESHOLD_MET' : 'LEARNING',
    sampleSize: valid.length,
    meanImprovementPips: round(mean, 5),
    standardDeviationPips: round(sd, 5),
    lower95Pips: round(lower95, 5),
    minimumSamples,
    minimumImprovementPips,
    readyForReview: enough && lower95 > minimumImprovementPips,
    promotionAllowed: false,
    note: 'Statistical evidence can trigger human review only; it never authorizes live execution or promotion.'
  };
}

module.exports = { VERSION, validateSnapshot, deriveMetrics, buildExitAssessment, evaluatePairedOutcomes };
