"use strict";
const crypto = require("node:crypto");
function isObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
function requireString(v, name, max = 128) { if (typeof v !== "string" || !v.trim() || v.length > max) throw new Error(`invalid_${name}`); return v.trim(); }
function finite(v, name, { min = -Infinity, max = Infinity, optional = false } = {}) { if (optional && v == null) return null; if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw new Error(`invalid_${name}`); return v; }
function sanitizeMarketSnapshot(input = {}) {
  if (!isObject(input)) throw new Error("invalid_snapshot");
  const snapshot = {
    observedAt: input.observedAt || new Date().toISOString(),
    source: requireString(input.source || "live-engine", "source", 64),
    symbol: requireString(input.symbol, "symbol", 32),
    timeframe: requireString(input.timeframe || "unknown", "timeframe", 16),
    bid: finite(input.bid, "bid", { min: 0 }), ask: finite(input.ask, "ask", { min: 0 }),
    spread: finite(input.spread, "spread", { min: 0, optional: true }),
    atr: finite(input.atr, "atr", { min: 0, optional: true }),
    momentum: finite(input.momentum, "momentum", { optional: true }),
    trend: typeof input.trend === "string" ? input.trend.slice(0, 32) : "unknown",
    session: typeof input.session === "string" ? input.session.slice(0, 32) : "unknown"
  };
  if (snapshot.ask < snapshot.bid) throw new Error("invalid_market_quotes");
  return snapshot;
}
function sanitizePosition(input = {}) {
  if (!isObject(input)) throw new Error("invalid_position");
  return {
    tradeId: requireString(String(input.tradeId || ""), "trade_id", 128),
    symbol: requireString(input.symbol, "symbol", 32),
    side: ["BUY", "SELL"].includes(String(input.side).toUpperCase()) ? String(input.side).toUpperCase() : (() => { throw new Error("invalid_side"); })(),
    units: finite(input.units, "units", { min: 0 }),
    openPrice: finite(input.openPrice, "open_price", { min: 0, optional: true }),
    unrealizedPnl: finite(input.unrealizedPnl, "unrealized_pnl"),
    mfe: finite(input.mfe, "mfe", { optional: true }), mae: finite(input.mae, "mae", { optional: true }),
    minutesOpen: finite(input.minutesOpen, "minutes_open", { min: 0 }),
    stopLoss: finite(input.stopLoss, "stop_loss", { min: 0, optional: true }),
    takeProfit: finite(input.takeProfit, "take_profit", { min: 0, optional: true }),
    observedAt: input.observedAt || new Date().toISOString()
  };
}
function stableHash(value) { return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
module.exports = { isObject, requireString, finite, sanitizeMarketSnapshot, sanitizePosition, stableHash };
