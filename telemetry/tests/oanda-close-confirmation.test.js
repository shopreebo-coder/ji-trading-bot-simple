"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { extractFullTradeCloseConfirmation } = require("../oanda-close-confirmation");

test("accepts an ORDER_FILL that explicitly closes the requested trade", () => {
  const result = extractFullTradeCloseConfirmation({
    data: {
      orderFillTransaction: {
        id: "6404",
        type: "ORDER_FILL",
        tradesClosed: [{ tradeID: "6395", units: "-100" }],
      },
    },
  }, "6395");
  assert.equal(result.confirmed, true);
  assert.equal(result.transactionId, "6404");
});

test("rejects an ORDER_FILL for a different trade", () => {
  const result = extractFullTradeCloseConfirmation({
    orderFillTransaction: {
      id: "7002",
      type: "ORDER_FILL",
      tradesClosed: [{ tradeID: "7001", units: "100" }],
    },
  }, "7003");
  assert.equal(result.confirmed, false);
  assert.equal(result.reason, "expected_trade_not_in_trades_closed");
});

test("does not mistake a partial trade reduction for a full close", () => {
  const result = extractFullTradeCloseConfirmation({
    orderFillTransaction: {
      id: "8002",
      type: "ORDER_FILL",
      tradeReduced: { tradeID: "8001", units: "10" },
    },
  }, "8001");
  assert.equal(result.confirmed, false);
});

test("rejects non-fill responses", () => {
  const result = extractFullTradeCloseConfirmation({
    orderCreateTransaction: { id: "9001", type: "MARKET_ORDER" },
  }, "9000");
  assert.equal(result.confirmed, false);
});
