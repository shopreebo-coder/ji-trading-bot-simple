"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { requireOrderFill, requireTradeCloseFill } = require("../oanda-confirmation");

test("entry requires an OANDA fill transaction", () => {
  assert.equal(requireOrderFill({ orderFillTransaction: { id: "101" } }).id, "101");
  assert.throws(() => requireOrderFill({ orderCreateTransaction: { id: "100" } }), { code: "OANDA_ORDER_FILL_NOT_CONFIRMED" });
  assert.throws(() => requireOrderFill({ orderRejectTransaction: { id: "102" } }), { code: "OANDA_ORDER_REJECTED" });
  assert.throws(() => requireOrderFill({ orderCancelTransaction: { id: "103" } }), { code: "OANDA_ORDER_CANCELLED" });
});

test("trade close requires an OANDA fill transaction", () => {
  assert.equal(requireTradeCloseFill({ orderFillTransaction: { id: "201", tradesClosed: [{ tradeID: "T-1" }] } }, "T-1").id, "201");
  assert.throws(() => requireTradeCloseFill({ orderFillTransaction: { id: "201", tradesClosed: [{ tradeID: "T-2" }] } }, "T-1"), { code: "OANDA_CLOSE_FILL_NOT_CONFIRMED" });
  assert.throws(() => requireTradeCloseFill({ lastTransactionID: "200" }), { code: "OANDA_CLOSE_FILL_NOT_CONFIRMED" });
  assert.throws(() => requireTradeCloseFill({ orderRejectTransaction: { id: "202" } }), { code: "OANDA_CLOSE_REJECTED" });
});
