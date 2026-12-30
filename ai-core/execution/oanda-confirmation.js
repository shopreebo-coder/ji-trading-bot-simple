"use strict";

function requireOrderFill(data) {
  if (data?.orderRejectTransaction) {
    const error = new Error("oanda_order_rejected");
    error.code = "OANDA_ORDER_REJECTED";
    error.brokerTransaction = data.orderRejectTransaction;
    throw error;
  }
  if (data?.orderCancelTransaction) {
    const error = new Error("oanda_order_cancelled");
    error.code = "OANDA_ORDER_CANCELLED";
    error.brokerTransaction = data.orderCancelTransaction;
    throw error;
  }
  if (!data?.orderFillTransaction?.id) {
    const error = new Error("oanda_order_fill_not_confirmed");
    error.code = "OANDA_ORDER_FILL_NOT_CONFIRMED";
    error.brokerResponse = data ?? null;
    throw error;
  }
  return data.orderFillTransaction;
}

function requireTradeCloseFill(data, expectedTradeId = null) {
  if (data?.orderRejectTransaction) {
    const error = new Error("oanda_close_rejected");
    error.code = "OANDA_CLOSE_REJECTED";
    error.brokerTransaction = data.orderRejectTransaction;
    throw error;
  }
  const fill = data?.orderFillTransaction;
  const closedTrades = Array.isArray(fill?.tradesClosed) ? fill.tradesClosed : [];
  const tradeConfirmed = expectedTradeId == null || closedTrades.some(item => String(item?.tradeID) === String(expectedTradeId));
  if (!fill?.id || !tradeConfirmed) {
    const error = new Error("oanda_close_fill_not_confirmed");
    error.code = "OANDA_CLOSE_FILL_NOT_CONFIRMED";
    error.brokerResponse = data ?? null;
    throw error;
  }
  return fill;
}

module.exports = { requireOrderFill, requireTradeCloseFill };
