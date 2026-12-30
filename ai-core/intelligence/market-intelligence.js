"use strict";
function finite(v) { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
function analyzeMarket(snapshot = {}) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) throw new Error("invalid_market_snapshot");
  const bid = finite(snapshot.bid), ask = finite(snapshot.ask), spread = finite(snapshot.spread);
  const atr = finite(snapshot.atrPips ?? snapshot.atr);
  const momentum = finite(snapshot.momentum);
  const missing = [];
  if (bid === null || ask === null) missing.push("bid_ask");
  if (atr === null) missing.push("atr");
  if (momentum === null) missing.push("momentum");
  if (bid !== null && ask !== null && ask < bid) throw new Error("crossed_market_quotes");
  const derivedSpread = spread ?? (bid !== null && ask !== null ? ask - bid : null);
  const spreadToAtr = derivedSpread !== null && atr !== null && atr > 0 ? derivedSpread / atr : null;
  return {
    schemaVersion: "market-analysis.v1", symbol: snapshot.symbol ?? null,
    observedAt: snapshot.observedAt ?? null,
    facts: { bid, ask, spread: derivedSpread, atrPips: atr, momentum, trend: snapshot.trend ?? null, session: snapshot.session ?? null },
    derived: { spreadToAtr }, missingFields: missing,
    interpretation: { spreadElevatedRelativeToAtr: spreadToAtr === null ? null : spreadToAtr >= 0.15 },
    mode: "DESCRIPTIVE_ONLY", executionAllowed: false
  };
}
module.exports = { analyzeMarket };
