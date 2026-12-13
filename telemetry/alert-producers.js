"use strict";

// Explicit, low-volume alert producers for the Live Bot process.
// This module observes persisted telemetry events only; it never changes trading decisions.
const DEFAULT_COOLDOWNS = Object.freeze({
  strategy_drift_alert: 30 * 60 * 1000,
  NEGATIVE_EDGE_ALERT: 30 * 60 * 1000,
  defense_mode_activated: 6 * 60 * 60 * 1000,
  candle_fetch_error: 5 * 60 * 1000,
});

function finiteLabel(value, suffix = "") {
  return Number.isFinite(Number(value)) ? Number(value) + suffix : "unknown";
}

function buildAlert(event) {
  const data = event?.data && typeof event.data === "object" ? event.data : event || {};
  const type = event?.type || data.type;

  if (type === "strategy_drift_alert") {
    return {
      type: "WARNING",
      source: "FOREX ENGINE PRO",
      title: "Strategy performance drift",
      description: "Recent trade performance has materially diverged from the longer-term baseline.",
      cause: "Rolling win rate differs from the all-time win rate by " + finiteLabel(data.driftPct, "%") + ".",
      consequences: "Recent strategy performance may no longer match its historical profile.",
      recommendation: "Review recent telemetry and strategy conditions. No automatic strategy change has been made.",
    };
  }

  if (type === "NEGATIVE_EDGE_ALERT") {
    return {
      type: "CRITICAL",
      source: "FOREX ENGINE PRO",
      title: "Negative trading edge detected",
      description: "The latest rolling trade sample meets the system's negative-edge warning conditions.",
      cause: "Rolling win rate " + finiteLabel(data.rolling10WR, "%") +
        "; MFE/MAE ratio " + finiteLabel(data.mfeMaeRatio) + ".",
      consequences: "Continuing without review may expose the account to a deteriorating strategy profile.",
      recommendation: "Review recent trades and risk settings. This alert does not stop trading or change parameters.",
    };
  }

  if (type === "defense_mode_activated") {
    return {
      type: "WARNING",
      source: "FOREX ENGINE PRO",
      title: "Temporary defense mode activated",
      description: "The bot activated its existing defensive filter after consecutive losses.",
      cause: finiteLabel(data.consecutiveLosses) + " consecutive losing trades.",
      consequences: "The existing entry filter is more restrictive until a winning trade clears defense mode.",
      recommendation: "Review the recent trade sequence. No additional action has been taken by the alert module.",
    };
  }

  if (type === "candle_fetch_error") {
    const symbol = typeof data.symbol === "string" ? data.symbol.slice(0, 24) : "unknown symbol";
    const timeframe = typeof data.timeframe === "string" ? data.timeframe.slice(0, 12) : "unknown timeframe";
    return {
      type: "WARNING",
      source: "FOREX ENGINE PRO",
      title: "Market data request failed",
      description: "The bot could not retrieve candle data for " + symbol + " (" + timeframe + ").",
      cause: "Market data request failed; HTTP status " + finiteLabel(data.httpStatus) + ".",
      consequences: "The affected analysis cycle may be incomplete.",
      recommendation: "Check OANDA connectivity and service health. The alert module does not retry or alter trading.",
    };
  }

  return null;
}

function createAlertProducer({ sendAlert, now = () => Date.now(), cooldowns = DEFAULT_COOLDOWNS } = {}) {
  if (typeof sendAlert !== "function") throw new TypeError("sendAlert dependency is required");
  const lastSent = new Map();

  function handleEvent(event) {
    const data = event?.data && typeof event.data === "object" ? event.data : event || {};
    const type = event?.type || data.type;
    const alert = buildAlert(event);
    if (!alert) return { accepted: false, reason: "event_not_mapped" };

    const key = type === "candle_fetch_error"
      ? [type, data.symbol || "unknown", data.timeframe || "unknown"].join(":")
      : type;
    const timestamp = now();
    const cooldown = Number.isFinite(cooldowns[type]) ? cooldowns[type] : 0;
    const previous = lastSent.get(key);
    if (previous != null && timestamp - previous < cooldown) {
      return { accepted: false, reason: "cooldown" };
    }

    lastSent.set(key, timestamp);
    Promise.resolve()
      .then(() => sendAlert(alert))
      .catch(() => {});
    return { accepted: true, alert };
  }

  return { handleEvent };
}

module.exports = { DEFAULT_COOLDOWNS, buildAlert, createAlertProducer };
