"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createOandaBrokerGateway } = require("../../../live/oanda-broker-gateway");

test("only Live constructs the OANDA broker gateway and retains credentials", () => {
  const root = path.join(__dirname, "../../..");
  const index = fs.readFileSync(path.join(root, "index.js"), "utf8");
  const runtime = fs.readFileSync(path.join(root, "ai-core/integrations/central-live-runtime.js"), "utf8");
  const host = fs.readFileSync(path.join(root, "ai-core/integrations/live-execution-host.js"), "utf8");
  assert.match(index, /createOandaBrokerGateway\(\{ http: axios, baseUrl: BASE_URL, accountId: ACCOUNT_ID, apiKey: API_KEY \}\)/);
  assert.match(runtime, /brokerPort/);
  const runtimeBody = runtime.slice(runtime.indexOf("async function createCentralLiveRuntime"));
  assert.doesNotMatch(runtimeBody, /createOandaReadClient|OandaExecutionAdapter|apiKey|http\.get|http\.post|http\.put/);
  assert.doesNotMatch(host, /OandaExecutionAdapter|apiKey|Authorization|baseUrl/);
});

test("Live broker gateway is the sole OANDA network boundary for reads and execution", async () => {
  const calls = [];
  const http = {
    async get(url, options) {
      calls.push(["GET", url]);
      if (url.endsWith("/pricing")) return { status: 200, data: { prices: [{ instrument: "EUR_USD", bids: [{ price: "1.1" }], asks: [{ price: "1.1001" }], time: new Date().toISOString() }] } };
      if (url.endsWith("/candles")) return { status: 200, data: { candles: [] } };
      if (url.endsWith("/summary")) return { status: 200, data: { account: { id: "acct", lastTransactionID: "123" } } };
      if (url.endsWith("/openTrades")) return { status: 200, data: { trades: [] } };
      if (url.endsWith("/trades")) return { status: 200, data: { trades: [{ id: "closed-1", state: "CLOSED" }] } };
      if (url.endsWith("/instruments")) return { status: 200, data: { instruments: [{ name: "EUR_USD", type: "CURRENCY", displayPrecision: 5, tradeUnitsPrecision: 0, pipLocation: -4, minimumTradeSize: "1", tradeable: true }] } };
      throw new Error("unexpected_get");
    },
    async post(url, body, options) { calls.push(["POST", url]); return { status: 200, data: { orderFillTransaction: { id: "124", type: "ORDER_FILL" } } }; },
    async put(url, body, options) { calls.push(["PUT", url]); return { status: 200, data: { orderFillTransaction: { id: "125", type: "ORDER_FILL", tradesClosed: [{ tradeID: "t-1", units: "100" }] } } }; },
  };
  const gateway = createOandaBrokerGateway({ http, baseUrl: "https://api-fxpractice.oanda.com", accountId: "acct", apiKey: "test-token" });
  assert.equal(gateway.environment, "practice");
  assert.equal((await gateway.getTransactionCursor()), "123");
  assert.deepEqual(await gateway.getClosedTrades(10), [{ id: "closed-1", state: "CLOSED" }]);
  const [instrument] = await gateway.getInstrumentSpecifications(["EUR_USD"]);
  assert.equal(instrument.symbol, "EUR_USD");
  assert.equal(instrument.pricePrecision, 5);
  assert.ok(Math.abs(instrument.minStopDistance - 0.0001) < 1e-12);
  assert.equal(instrument.minTradeUnits, 1);
  assert.equal(instrument.tradeUnitSteps, 1);
  assert.equal(instrument.tradeable, true);
  const result = await gateway.execute({ action: "CLOSE", tradeId: "t-1" });
  assert.equal(result.status, "FILLED");
  assert.deepEqual(calls.map(call => call[0]), ["GET", "GET", "GET", "PUT"]);
  assert.match(calls[1][1], /\/trades$/);
});

test("OANDA metadata auto-configuration covers all six configured FX symbols", async () => {
  const symbols = ["EUR_USD", "GBP_USD", "USD_JPY", "AUD_USD", "USD_CHF", "EUR_JPY"];
  const calls = [];
  const http = {
    async get(url, options) {
      calls.push({ url, options });
      if (!url.endsWith("/instruments")) throw new Error("unexpected_get");
      return { status: 200, data: { instruments: symbols.map((name, index) => ({
        name, type: "CURRENCY", displayPrecision: name.endsWith("JPY") ? 3 : 5,
        tradeUnitsPrecision: 0, pipLocation: name.endsWith("JPY") ? -2 : -4,
        minimumTradeSize: "1", tradeable: true,
      })) } };
    },
    async post() { throw new Error("unexpected_post"); },
    async put() { throw new Error("unexpected_put"); },
  };
  const gateway = createOandaBrokerGateway({ http, baseUrl: "https://api-fxpractice.oanda.com", accountId: "acct", apiKey: "test-token" });
  const specs = await gateway.getInstrumentSpecifications(symbols);
  assert.equal(specs.length, 6);
  assert.deepEqual(specs.map(item => item.symbol), symbols);
  assert.equal(specs.find(item => item.symbol === "USD_JPY").pricePrecision, 3);
  assert.equal(specs.find(item => item.symbol === "USD_JPY").pipSize, 0.01);
  assert.equal(specs.find(item => item.symbol === "EUR_USD").pricePrecision, 5);
  assert.equal(specs.every(item => item.tradeable === true && item.minTradeUnits === 1 && item.tradeUnitSteps === 1), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.params.instruments, symbols.join(","));
});

test("OANDA metadata auto-configuration fails closed when any configured symbol is missing", async () => {
  const http = {
    async get() { return { status: 200, data: { instruments: [{ name: "EUR_USD", type: "CURRENCY", displayPrecision: 5, tradeUnitsPrecision: 0, pipLocation: -4, minimumTradeSize: "1", tradeable: true }] } }; },
    async post() { throw new Error("unexpected_post"); }, async put() { throw new Error("unexpected_put"); },
  };
  const gateway = createOandaBrokerGateway({ http, baseUrl: "https://api-fxpractice.oanda.com", accountId: "acct", apiKey: "test-token" });
  await assert.rejects(() => gateway.getInstrumentSpecifications(["EUR_USD", "GBP_USD"]), /oanda_instrument_metadata_missing:GBP_USD/);
});
