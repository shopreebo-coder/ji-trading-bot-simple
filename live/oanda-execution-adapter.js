"use strict";

/**
 * Minimal OANDA v20 command adapter. Credentials and account identifiers are
 * injected by the host (FOREX ENGINE PRO); they are never part of AI context.
 * The adapter does not retry requests. A transport error is intentionally
 * allowed to reach CommandDispatcher, which records UNKNOWN for reconciliation.
 */
class OandaExecutionAdapter {
  constructor({ http, baseUrl, accountId, headers }) {
    if (!http || typeof http.post !== "function" || typeof http.put !== "function") {
      throw new TypeError("oanda_http_client_required");
    }
    if (typeof baseUrl !== "string" || !/^https:\/\//.test(baseUrl)) {
      throw new Error("oanda_https_base_url_required");
    }
    if (typeof accountId !== "string" || !accountId.trim()) throw new Error("oanda_account_id_required");
    if (!headers || typeof headers.Authorization !== "string" || !headers.Authorization.startsWith("Bearer ")) {
      throw new Error("oanda_bearer_headers_required");
    }
    this.http = http;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.accountId = accountId;
    this.headers = headers;
  }

  url(path) { return `${this.baseUrl}/v3/accounts/${encodeURIComponent(this.accountId)}${path}`; }

  async execute(command) {
    switch (command.action) {
      case "OPEN": return this.open(command);
      case "MODIFY_SL": return this.modifyProtection(command, "stopLoss");
      case "MODIFY_TP": return this.modifyProtection(command, "takeProfit");
      case "PARTIAL_CLOSE": return this.close(command, String(command.closeUnits));
      case "CLOSE": return this.close(command, "ALL");
      case "HOLD":
      case "NO_TRADE": return { status: "FILLED", brokerAction: "NOOP", reason: command.action };
      default: throw new Error("oanda_unsupported_command_action");
    }
  }

  async open(command) {
    const signedUnits = command.side === "BUY" ? command.units : -command.units;
    const body = { order: {
      type: "MARKET", instrument: command.symbol, units: String(signedUnits),
      timeInForce: "FOK", positionFill: "DEFAULT",
      stopLossOnFill: { price: String(command.stopLoss), timeInForce: "GTC" },
      takeProfitOnFill: { price: String(command.takeProfit), timeInForce: "GTC" },
      clientExtensions: { id: command.messageId.slice(0,  clientExtensionLimit), tag: "FOREX_ENGINE_PRO", comment: "AI_CORE" },
    } };
    const response = await this.http.post(this.url("/orders"), body, { headers: this.headers });
    return normalizeOrderResponse(response?.data);
  }

  async modifyProtection(command, field) {
    const order = field === "stopLoss"
      ? { stopLoss: { price: String(command.stopLoss), timeInForce: "GTC" } }
      : { takeProfit: { price: String(command.takeProfit), timeInForce: "GTC" } };
    const response = await this.http.put(
      this.url(`/trades/${encodeURIComponent(command.tradeId)}/orders`), order,
      { headers: this.headers },
    );
    return normalizeProtectionResponse(response?.data, field);
  }

  async close(command, units) {
    const response = await this.http.put(
      this.url(`/trades/${encodeURIComponent(command.tradeId)}/close`),
      { units }, { headers: this.headers },
    );
    return normalizeCloseResponse(response?.data);
  }
}

const clientExtensionLimit = 128;
function compactResponse(data) {
  if (!data || typeof data !== "object") return null;
  const result = {};
  for (const key of ["id", "tradeID", "orderID", "transactionID", "reason", "status", "price", "units", "instrument"]) {
    if (data[key] != null) result[key] = data[key];
  }
  for (const key of ["tradeOpened", "tradesOpened", "tradesClosed", "tradeReduced"]) {
    if (data[key] != null) result[key] = data[key];
  }
  return result;
}
function normalizeOrderResponse(data) {
  if (!data || typeof data !== "object") return { status: "UNKNOWN", reason: "empty_oanda_order_response" };
  if (data.orderRejectTransaction) return { status: "REJECTED", brokerResponse: compactResponse(data.orderRejectTransaction) };
  if (data.orderCancelTransaction) return { status: "CANCELLED", brokerResponse: compactResponse(data.orderCancelTransaction) };
  if (data.orderFillTransaction) return { status: "FILLED", brokerResponse: compactResponse(data.orderFillTransaction) };
  if (data.orderCreateTransaction) return { status: "UNKNOWN", reason: "market_order_submission_without_fill_requires_reconciliation", brokerResponse: compactResponse(data.orderCreateTransaction) };
  return { status: "UNKNOWN", reason: "unrecognized_oanda_order_response" };
}

function normalizeProtectionResponse(data, field) {
  if (!data || typeof data !== "object") return { status: "UNKNOWN", reason: "empty_oanda_protection_response" };
  const prefix = field === "stopLoss" ? "stopLossOrder" : "takeProfitOrder";
  const rejected = data[`${prefix}RejectTransaction`];
  if (rejected) return { status: "REJECTED", brokerResponse: compactResponse(rejected) };
  const filled = data[`${prefix}FillTransaction`];
  if (filled) return { status: "FILLED", brokerResponse: compactResponse(filled) };
  const created = data[`${prefix}Transaction`];
  if (created) return { status: "SUBMITTED", brokerResponse: compactResponse(created) };
  return { status: "UNKNOWN", reason: "unrecognized_oanda_protection_response" };
}

function normalizeCloseResponse(data) {
  if (!data || typeof data !== "object") return { status: "UNKNOWN", reason: "empty_oanda_close_response" };
  if (data.orderRejectTransaction) return { status: "REJECTED", brokerResponse: compactResponse(data.orderRejectTransaction) };
  if (data.orderFillTransaction) return { status: "FILLED", brokerResponse: compactResponse(data.orderFillTransaction) };
  return { status: "UNKNOWN", reason: "close_fill_not_confirmed" };
}

module.exports = { OandaExecutionAdapter, normalizeOrderResponse, normalizeProtectionResponse, normalizeCloseResponse };
