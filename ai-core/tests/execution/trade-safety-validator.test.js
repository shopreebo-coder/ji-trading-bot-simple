"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { validateTradeSafety } = require("../../execution/trade-safety-validator");

const policy = { maxDailyLossPercent: 3, maxDrawdownPercent: 10, maxGrossExposurePercent: 50, maxOpenPositions: 2, minMarginAvailable: 100, maxRiskPercent: 1, minStopDistance: { EUR_USD: 0.0001 }, pricePrecision: { EUR_USD: 5 }, minTradeUnits: { EUR_USD: 100 }, tradeUnitSteps: { EUR_USD: 1 }, stopLossTighteningOnly: true };
const state = { available: true, account: { equity: 10000, marginAvailable: 5000, dailyLossPercent: 1, drawdownPercent: 2, grossExposurePercent: 10, openPositions: 1 }, market: { bid: 1.10000, ask: 1.10002 }, positions: [{ tradeId: "t1", symbol: "EUR_USD", side: "BUY", units: 1000, stopLoss: 1.09500, takeProfit: 1.11000 }] };
const open = { action: "OPEN", symbol: "EUR_USD", side: "BUY", units: 1000, riskPercent: 0.5, stopLoss: 1.09900, takeProfit: 1.10200 };

test("allows a fully specified entry within explicit account policy", () => assert.equal(validateTradeSafety(open, state, policy).allowed, true));
test("fails closed when account loss data is missing", () => { const s = structuredClone(state); delete s.account.dailyLossPercent; assert.equal(validateTradeSafety(open, s, policy).reason, "account_dailyLossPercent_unknown"); });
test("vetoes daily loss breach", () => { const s = structuredClone(state); s.account.dailyLossPercent = 4; assert.equal(validateTradeSafety(open, s, policy).reason, "daily_loss_limit"); });
test("vetoes stop/target on wrong side", () => assert.equal(validateTradeSafety({ ...open, stopLoss: 1.10100 }, state, policy).reason, "invalid_buy_protection_direction_or_distance"));
test("vetoes loosening an existing BUY stop", () => assert.equal(validateTradeSafety({ action: "MODIFY_SL", symbol: "EUR_USD", tradeId: "t1", stopLoss: 1.09400 }, state, policy).reason, "stop_loss_cannot_be_loosened"));
test("allows tightening an existing BUY stop", () => assert.equal(validateTradeSafety({ action: "MODIFY_SL", symbol: "EUR_USD", tradeId: "t1", stopLoss: 1.09700 }, state, policy).allowed, true));
test("vetoes partial close beyond current position", () => assert.equal(validateTradeSafety({ action: "PARTIAL_CLOSE", symbol: "EUR_USD", tradeId: "t1", closeUnits: 1000 }, state, policy).reason, "partial_close_units_out_of_range"));
test("vetoes partial close violating unit step", () => assert.equal(validateTradeSafety({ action: "PARTIAL_CLOSE", symbol: "EUR_USD", tradeId: "t1", closeUnits: 100.5 }, state, policy).reason, "partial_close_unit_step_invalid"));
test("vetoes a new entry when the open-position cap is already reached", () => {
  const s = structuredClone(state); s.account.openPositions = 2;
  assert.equal(validateTradeSafety(open, s, policy).reason, "open_position_limit");
});
test("vetoes a new entry when the UTC daily trade cap is already reached", () => {
  const s = structuredClone(state); s.account.dailyTrades = 10;
  assert.equal(validateTradeSafety(open, s, { ...policy, maxDailyTrades: 10 }).reason, "daily_trade_limit_reached");
});
