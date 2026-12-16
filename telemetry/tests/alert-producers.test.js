"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildAlert, createAlertProducer } = require("../alert-producers");

test("maps only explicitly approved Live Bot events", () => {
  assert.equal(buildAlert({ type: "trade_open", data: {} }), null);
  assert.equal(buildAlert({ type: "signal_detected", data: {} }), null);
  assert.equal(buildAlert({ type: "strategy_drift_alert", data: { driftPct: 23.5 } }).type, "WARNING");
  assert.equal(buildAlert({ type: "NEGATIVE_EDGE_ALERT", data: { rolling10WR: 20, mfeMaeRatio: 0.3 } }).type, "CRITICAL");
  assert.equal(buildAlert({ type: "defense_mode_activated", data: { consecutiveLosses: 3 } }).type, "WARNING");
});

test("sends a mapped event asynchronously without exposing raw OANDA response details", async () => {
  const sent = [];
  const producer = createAlertProducer({ sendAlert: async alert => { sent.push(alert); } });
  const result = producer.handleEvent({
    type: "candle_fetch_error",
    data: {
      symbol: "EUR_USD",
      timeframe: "M5",
      httpStatus: 401,
      message: "sensitive provider response",
      responseBody: "private response body",
    },
  });
  assert.equal(result.accepted, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.match(sent[0].description, /EUR_USD/);
  assert.doesNotMatch(JSON.stringify(sent[0]), /sensitive provider response|private response body/);
});

test("deduplicates repeated alerts within the cooldown window", async () => {
  let timestamp = 1000;
  const sent = [];
  const producer = createAlertProducer({
    sendAlert: async alert => { sent.push(alert); },
    now: () => timestamp,
    cooldowns: { strategy_drift_alert: 60000 },
  });
  assert.equal(producer.handleEvent({ type: "strategy_drift_alert", data: { driftPct: 25 } }).accepted, true);
  assert.equal(producer.handleEvent({ type: "strategy_drift_alert", data: { driftPct: 26 } }).reason, "cooldown");
  timestamp += 60000;
  assert.equal(producer.handleEvent({ type: "strategy_drift_alert", data: { driftPct: 27 } }).accepted, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 2);
});

test("uses independent cooldowns for candle errors by symbol and timeframe", () => {
  const producer = createAlertProducer({ sendAlert: async () => {}, now: () => 5000 });
  const first = producer.handleEvent({ type: "candle_fetch_error", data: { symbol: "EUR_USD", timeframe: "M5" } });
  const duplicate = producer.handleEvent({ type: "candle_fetch_error", data: { symbol: "EUR_USD", timeframe: "M5" } });
  const other = producer.handleEvent({ type: "candle_fetch_error", data: { symbol: "GBP_USD", timeframe: "M5" } });
  assert.equal(first.accepted, true);
  assert.equal(duplicate.reason, "cooldown");
  assert.equal(other.accepted, true);
});
test("accepts the persisted telemetry row shape emitted by telemetry/index.js", () => {
  const alert = buildAlert({
    id: 42,
    ts: "2026-12-16T19:00:00.000Z",
    botId: "BotA",
    type: "strategy_drift_alert",
    symbol: null,
    data: {
      type: "strategy_drift_alert",
      driftPct: 24.2,
      windowWinRate: 30,
      allTimeWinRate: 54.2,
      ts: "2026-12-16T19:00:00.000Z",
      botId: "BotA",
    },
  });
  assert.equal(alert.type, "WARNING");
  assert.match(alert.cause, /24.2%/);
});
