"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { OandaExecutionAdapter, normalizeOrderResponse } = require("../../../live/oanda-execution-adapter");

function makeAdapter() {
  const calls = [];
  const http = {
    async post(url, body, config) { calls.push({ method: "POST", url, body, config }); return { data: { orderFillTransaction: { id: "tx-1" } } }; },
    async put(url, body, config) {
      calls.push({ method: "PUT", url, body, config });
      if (body?.stopLoss) return { data: { stopLossOrderTransaction: { id: "tx-sl" } } };
      if (body?.takeProfit) return { data: { takeProfitOrderTransaction: { id: "tx-tp" } } };
      if (body?.units) return { data: { orderFillTransaction: { id: "tx-close" } } };
      return { data: {} };
    },
  };
  return { adapter: new OandaExecutionAdapter({ http, baseUrl: "https://api-fxpractice.oanda.com", accountId: "acct/123", headers: { Authorization: "Bearer secret" } }), calls };
}
const base = { messageId: "message-123", action: "OPEN", symbol: "EUR_USD", side: "BUY", units: 100, stopLoss: 1.08, takeProfit: 1.12 };

test("OANDA adapter requires HTTPS, account and bearer credentials", () => {
  assert.throws(() => new OandaExecutionAdapter({ http: {}, baseUrl: "http://bad", accountId: "a", headers: {} }), /oanda_http_client_required/);
  assert.throws(() => new OandaExecutionAdapter({ http: { post() {}, put() {} }, baseUrl: "http://bad", accountId: "a", headers: { Authorization: "Bearer x" } }), /oanda_https_base_url_required/);
});

test("OPEN sends signed units and broker-side SL/TP protection", async () => {
  const { adapter, calls } = makeAdapter();
  const result = await adapter.execute(base);
  assert.equal(result.status, "FILLED");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].body.order.units, "100");
  assert.equal(calls[0].body.order.stopLossOnFill.price, "1.08");
  assert.equal(calls[0].body.order.takeProfitOnFill.price, "1.12");
  assert.equal(calls[0].body.order.clientExtensions.id, "message-123");
  assert.match(calls[0].url, /accounts\/acct%2F123\/orders$/);
});

test("SELL uses negative OANDA units", async () => {
  const { adapter, calls } = makeAdapter();
  await adapter.execute({ ...base, side: "SELL" });
  assert.equal(calls[0].body.order.units, "-100");
});

test("position commands use the exact trade id and requested fields", async () => {
  const { adapter, calls } = makeAdapter();
  const sl = await adapter.execute({ action: "MODIFY_SL", tradeId: "trade-7", stopLoss: 1.09 });
  const tp = await adapter.execute({ action: "MODIFY_TP", tradeId: "trade-7", takeProfit: 1.13 });
  const partial = await adapter.execute({ action: "PARTIAL_CLOSE", tradeId: "trade-7", closeUnits: 25 });
  const full = await adapter.execute({ action: "CLOSE", tradeId: "trade-7" });
  assert.equal(sl.status, "SUBMITTED");
  assert.equal(tp.status, "SUBMITTED");
  assert.equal(partial.status, "FILLED");
  assert.equal(full.status, "FILLED");
  assert.deepEqual(calls.map(x => x.body), [
    { stopLoss: { price: "1.09", timeInForce: "GTC" } },
    { takeProfit: { price: "1.13", timeInForce: "GTC" } },
    { units: "25" }, { units: "ALL" },
  ]);
  assert.equal(calls[0].url, "https://api-fxpractice.oanda.com/v3/accounts/acct%2F123/trades/trade-7/orders");
});

test("order response normalizer distinguishes fill, rejection and unknown", () => {
  assert.equal(normalizeOrderResponse({ orderFillTransaction: { id: "1" } }).status, "FILLED");
  assert.equal(normalizeOrderResponse({ orderRejectTransaction: { id: "2" } }).status, "REJECTED");
  assert.equal(normalizeOrderResponse({ orderCreateTransaction: { id: "3" } }).status, "UNKNOWN");
  assert.equal(normalizeOrderResponse({ orderCancelTransaction: { id: "4" } }).status, "CANCELLED");
  assert.equal(normalizeOrderResponse({}).status, "UNKNOWN");
});

test("HOLD and NO_TRADE never call OANDA", async () => {
  const { adapter, calls } = makeAdapter();
  assert.equal((await adapter.execute({ action: "HOLD" })).status, "FILLED");
  assert.equal((await adapter.execute({ action: "NO_TRADE" })).status, "FILLED");
  assert.equal(calls.length, 0);
});


test("protection updates are not reported as filled without a fill transaction", async () => {
  const calls = [];
  const http = {
    async post() { return { data: {} }; },
    async put(url, body) { calls.push({ url, body }); return { data: { lastTransactionID: "tx-9" } }; },
  };
  const adapter = new OandaExecutionAdapter({ http, baseUrl: "https://api-fxpractice.oanda.com", accountId: "a", headers: { Authorization: "Bearer x" } });
  const result = await adapter.execute({ action: "MODIFY_SL", tradeId: "t-1", stopLoss: 1.1 });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.reason, "unrecognized_oanda_protection_response");
});

test("close is not reported as filled without OANDA fill confirmation", async () => {
  const http = { async post() { return { data: {} }; }, async put() { return { data: { lastTransactionID: "tx-10" } }; } };
  const adapter = new OandaExecutionAdapter({ http, baseUrl: "https://api-fxpractice.oanda.com", accountId: "a", headers: { Authorization: "Bearer x" } });
  const result = await adapter.execute({ action: "CLOSE", tradeId: "t-1" });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.reason, "close_fill_not_confirmed");
});
