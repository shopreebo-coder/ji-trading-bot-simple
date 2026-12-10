"use strict";

/**
 * Accept only an OANDA ORDER_FILL that explicitly lists the requested trade
 * under tradesClosed. This bot's close endpoint requests a full close (no
 * units parameter), so tradeReduced is deliberately not treated as closed.
 */
function extractFullTradeCloseConfirmation(response, expectedTradeId) {
  const tradeId = String(expectedTradeId ?? "").trim();
  if (!tradeId) return { confirmed: false, reason: "missing_expected_trade_id" };

  const fill = response?.data?.orderFillTransaction || response?.orderFillTransaction;
  if (!fill || fill.type !== "ORDER_FILL" || !fill.id) {
    return { confirmed: false, reason: "missing_order_fill_transaction" };
  }

  const closed = Array.isArray(fill.tradesClosed) ? fill.tradesClosed : [];
  const exact = closed.find(item => String(item?.tradeID ?? "") === tradeId);
  if (!exact) {
    return {
      confirmed: false,
      reason: "expected_trade_not_in_trades_closed",
      transactionId: String(fill.id),
    };
  }

  return {
    confirmed: true,
    transactionId: String(fill.id),
    tradeId,
    units: exact.units == null ? null : String(exact.units),
    fill,
  };
}

module.exports = { extractFullTradeCloseConfirmation };
