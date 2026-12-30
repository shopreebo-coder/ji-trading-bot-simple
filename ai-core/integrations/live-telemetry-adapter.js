"use strict";
const crypto = require("node:crypto");

function toIso(value) {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
function finiteOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}
function normalizeTrades(openTrades) {
  if (Array.isArray(openTrades)) return openTrades.map((trade, i) => [String(trade?.symbol || i), trade]);
  if (openTrades && typeof openTrades === "object") return Object.entries(openTrades);
  return [];
}

/**
 * Convert FOREX ENGINE PRO telemetry/server.js `live` state into a strictly
 * read-only AI Core observation. This is NOT an OANDA position record.
 */
function buildLiveSnapshot(live = {}, options = {}) {
  const observedAt = toIso(options.observedAt) || new Date().toISOString();
  const staleAfterMs = Number.isFinite(options.staleAfterMs) ? options.staleAfterMs : 30_000;
  const lastSeen = toIso(live.lastSeen);
  const lastSeenMs = lastSeen ? Date.parse(lastSeen) : null;
  const observedMs = Date.parse(observedAt);
  const ageMs = lastSeenMs === null ? null : Math.max(0, observedMs - lastSeenMs);
  const isStale = ageMs === null || ageMs > staleAfterMs;

  const positions = normalizeTrades(live.openTrades).map(([key, raw]) => {
    const trade = raw && typeof raw === "object" ? raw : {};
    const entryTime = toIso(trade.entryTime);
    const minutesOpen = entryTime ? Math.max(0, (observedMs - Date.parse(entryTime)) / 60_000) : null;
    const side = typeof trade.side === "string" ? trade.side.toUpperCase() : null;
    return {
      dashboardKey: String(key),
      symbol: typeof trade.symbol === "string" && trade.symbol ? trade.symbol : String(key),
      side: ["BUY", "SELL"].includes(side) ? side : null,
      currentPips: finiteOrNull(trade.pips),
      peakPips: finiteOrNull(trade.peak),
      breakEven: typeof trade.breakEven === "boolean" ? trade.breakEven : null,
      entryTime,
      minutesOpen,
      dataQuality: {
        brokerTradeId: false, units: false, accountCurrencyUnrealizedPnl: false,
        mae: false, stopLoss: false, takeProfit: false, bidAsk: false,
      },
    };
  });

  const payload = {
    schemaVersion: "1.1.0",
    source: "forex-engine-pro-telemetry-live-state",
    readOnly: true,
    executionEnabled: false,
    observedAt,
    botStatus: typeof live.botStatus === "string" ? live.botStatus : "unknown",
    dailyTrades: finiteOrNull(live.dailyTrades),
    lastSeen,
    telemetry: { isStale, ageMs, staleAfterMs },
    openPositionCount: positions.length,
    positions,
    limitations: [
      "This is dashboard telemetry, not a broker-authoritative position snapshot.",
      "Pips are not account-currency P/L.",
      "Broker IDs, units, MAE, SL/TP and bid/ask are unavailable in this source.",
      ...(isStale ? ["Telemetry is stale or has no lastSeen timestamp; do not use for execution decisions."] : []),
    ],
  };
  payload.snapshotHash = crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return payload;
}
module.exports = { buildLiveSnapshot, finiteOrNull, normalizeTrades };
