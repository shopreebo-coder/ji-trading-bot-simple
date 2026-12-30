"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeOandaMarket, normalizeOandaAccountState, createLiveSnapshotProvider } = require("../../integrations/live-snapshot-provider");

function marketInputs() {
  const now = Date.parse("2026-12-07T12:00:00.000Z");
  const candles = Array.from({ length: 20 }, (_, i) => ({ time: new Date(now - (19 - i) * 300_000).toISOString(), complete: true, mid: { h: String(1.1 + i * 0.0001 + 0.0005), l: String(1.1 + i * 0.0001 - 0.0005), c: String(1.1 + i * 0.0001) } }));
  return { price: { instrument: "EUR_USD", status: "tradeable", time: new Date(now).toISOString(), bids: [{ price: "1.101" }], asks: [{ price: "1.102" }] }, candles };
}

test("OANDA market normalization creates validated quote and ATR snapshot", () => {
  const snapshot = normalizeOandaMarket({ ...marketInputs(), timeframe: "M5", observedAt: "2026-12-07T12:00:00.000Z" });
  assert.equal(snapshot.symbol, "EUR_USD");
  assert.equal(snapshot.bid, 1.101);
  assert.equal(snapshot.ask, 1.102);
  assert.ok(snapshot.atr > 0);
  assert.equal(snapshot.trend, "up");
});

test("market snapshot rejects incomplete or invalid broker data", () => {
  assert.throws(() => normalizeOandaMarket({ price: marketInputs().price, candles: [], timeframe: "M5" }), /candles_insufficient/);
  assert.throws(() => normalizeOandaMarket({ ...marketInputs(), price: { ...marketInputs().price, asks: [{ price: "1.100" }] }, timeframe: "M5", observedAt: "2026-12-07T12:00:00.000Z" }), /crossed_market/);
});

test("account normalization preserves signed trade direction and hashes canonical account state", () => {
  const state = normalizeOandaAccountState({ account: { id: "acct-1", balance: "250", marginUsed: "12", currency: "GBP" }, trades: [{ id: "t-1", instrument: "EUR_USD", currentUnits: "-100", unrealizedPL: "-0.5", openTime: "2026-12-07T11:00:00Z", stopLossOrder: { price: "1.12" } }] });
  assert.equal(state.positions[0].side, "SELL");
  assert.equal(state.positions[0].units, 100);
  assert.equal(state.currency, "GBP");
  assert.equal(state.accountStateVersion.length, 64);
  assert.equal(state.equity, undefined);
  assert.equal(state.marginAvailable, undefined);
});

test("snapshot provider requires the exact unexpired snapshot used by the AI command", async () => {
  let now = Date.parse("2026-12-07T12:00:00.000Z");
  const input = marketInputs();
  const provider = createLiveSnapshotProvider({ getPrice: async () => input.price, getCandles: async () => input.candles, getAccount: async () => ({ id: "acct-1", balance: "250", marginUsed: "12", currency: "GBP" }), getOpenTrades: async () => [], clock: () => now, cacheTtlMs: 500 });
  const snapshot = await provider.getMarketSnapshot("EUR_USD", "M5");
  const state = await provider.getCurrentState({ symbol: "EUR_USD", sourceSnapshotHash: snapshot.sourceSnapshotHash });
  assert.equal(state.available, true);
  assert.equal(state.sourceSnapshotHash, snapshot.sourceSnapshotHash);
  now += 501;
  assert.equal((await provider.getCurrentState({ symbol: "EUR_USD", sourceSnapshotHash: snapshot.sourceSnapshotHash })).available, false);
});


test("market snapshot rejects stale quotes and stale completed candles", () => {
  const input = marketInputs();
  const stalePrice = { ...input.price, time: "2026-12-07T11:59:00.000Z" };
  assert.throws(() => normalizeOandaMarket({ price: stalePrice, candles: input.candles, timeframe: "M5", observedAt: "2026-12-07T12:00:00.000Z" }), /quote_stale_or_future/);
  const staleCandles = input.candles.map(c => ({ ...c, time: "2026-12-07T11:00:00.000Z" }));
  assert.throws(() => normalizeOandaMarket({ price: input.price, candles: staleCandles, timeframe: "M5", observedAt: "2026-12-07T12:00:00.000Z" }), /candle_stale_or_future/);
});

test("market snapshot rejects non-tradeable instrument status", () => {
  const input = marketInputs();
  assert.throws(() => normalizeOandaMarket({ price: { ...input.price, status: "non-tradeable" }, candles: input.candles, timeframe: "M5", observedAt: "2026-12-07T12:00:00.000Z" }), /not_tradeable/);
});

test("OANDA read client uses Live-owned credentials and validates each read payload", async () => {
  const { createOandaReadClient } = require("../../../live/oanda-read-adapter");
  const calls = [];
  const http = { async get(url, config) {
    calls.push({ url, config });
    if (url.endsWith("/pricing")) return { status: 200, data: { prices: [{ instrument: "EUR_USD", status: "tradeable" }] } };
    if (url.endsWith("/candles")) return { status: 200, data: { candles: [] } };
    if (url.endsWith("/summary")) return { status: 200, data: { account: { id: "acct-1" } } };
    if (url.endsWith("/transactions/TX-1")) return { status: 200, data: { transaction: { id: "TX-1", type: "ORDER_FILL" } } };
    if (url.endsWith("/transactions/sinceid")) return { status: 200, data: { transactions: [], lastTransactionID: "123" } };
    return { status: 200, data: { trades: [] } };
  } };
  const client = createOandaReadClient({ http, baseUrl: "https://api-fxpractice.oanda.com", accountId: "acct-1", headers: { Authorization: "Bearer test" } });
  assert.equal((await client.getPrice("EUR_USD")).instrument, "EUR_USD");
  assert.deepEqual(await client.getCandles("EUR_USD", "M5"), []);
  assert.equal((await client.getAccount()).id, "acct-1");
  assert.deepEqual(await client.getOpenTrades(), []);
  assert.equal((await client.getTransaction("TX-1")).id, "TX-1");
  const since = await client.getTransactionsSinceId("123");
  assert.deepEqual(since, { transactions: [], lastTransactionID: "123" });
  assert.equal(calls.length, 6);
  assert.equal(calls[5].config.params.id, "123");
  assert.ok(calls.every(call => call.config.headers.Authorization === "Bearer test"));
   assert.throws(() => createOandaReadClient({ http, baseUrl: "http://api-fxpractice.oanda.com", accountId: "acct-1", headers: {} }), /https_base_url/);
});


test("account normalization preserves explicitly supplied NAV and available margin", () => {
  const state = normalizeOandaAccountState({ account: { id: "acct-2", balance: "250", NAV: "252.5", marginUsed: "12", marginAvailable: "900", currency: "GBP" }, trades: [] });
  assert.equal(state.equity, 252.5);
  assert.equal(state.marginAvailable, 900);
  assert.equal(state.positions.length, 0);
});

test("snapshot provider fetches fresh position and direct conversion quotes bound to account and market versions", async () => {
  let now = Date.parse("2026-12-07T12:00:00.000Z");
  const input = marketInputs();
  const calls = [];
  const getPrice = async symbol => {
    calls.push(symbol);
    if (symbol === "EUR_USD") return input.price;
    if (symbol === "USD_GBP") return { instrument: symbol, status: "tradeable", time: new Date(now).toISOString(), bids: [{ price: "0.79" }], asks: [{ price: "0.80" }] };
    throw new Error("instrument_unavailable");
  };
  const provider = createLiveSnapshotProvider({ getPrice, getCandles: async () => input.candles, getAccount: async () => ({ id: "acct-1", balance: "250", NAV: "250", marginUsed: "0", currency: "GBP" }), getOpenTrades: async () => [{ id: "t-1", instrument: "EUR_USD", currentUnits: "100", openTime: "2026-12-07T11:00:00.000Z" }], clock: () => now });
  const snapshot = await provider.getMarketSnapshot("EUR_USD", "M5");
  calls.length = 0;
  const state = await provider.getCurrentState({ symbol: "EUR_USD", sourceSnapshotHash: snapshot.sourceSnapshotHash });
  const result = await provider.getRiskMarketData({ accountState: state.accountState, accountStateVersion: state.accountStateVersion, sourceSnapshotHash: snapshot.sourceSnapshotHash });
  assert.equal(result.available, true);
  assert.equal(result.accountStateVersion, state.accountStateVersion);
  assert.equal(result.sourceSnapshotHash, snapshot.sourceSnapshotHash);
  assert.equal(result.markets.EUR_USD.bid, 1.101);
  assert.equal(result.conversionRates.USD_GBP.bid, 0.79);
  assert.deepEqual(calls.sort(), ["EUR_USD", "USD_GBP"].sort());
});


test("risk market data rejects an account state not produced for the exact market snapshot", async () => {
  let now = Date.parse("2026-12-07T12:00:00.000Z");
  const input = marketInputs();
  const provider = createLiveSnapshotProvider({
    getPrice: async symbol => symbol === "EUR_USD" ? input.price : ({ instrument: symbol, status: "tradeable", time: new Date(now).toISOString(), bids: [{ price: "0.79" }], asks: [{ price: "0.80" }] }),
    getCandles: async () => input.candles,
    getAccount: async () => ({ id: "acct-1", balance: "250", NAV: "250", marginUsed: "0", currency: "GBP" }),
    getOpenTrades: async () => [{ id: "t-1", instrument: "EUR_USD", currentUnits: "100", openTime: "2026-12-07T11:00:00.000Z" }], clock: () => now,
  });
  const snapshot = await provider.getMarketSnapshot("EUR_USD", "M5");
  const state = await provider.getCurrentState({ symbol: "EUR_USD", sourceSnapshotHash: snapshot.sourceSnapshotHash });
  await assert.rejects(() => provider.getRiskMarketData({
    accountState: { ...state.accountState, equity: 999 },
    accountStateVersion: state.accountStateVersion,
    sourceSnapshotHash: snapshot.sourceSnapshotHash,
  }), /risk_account_snapshot_mismatch/);
});

test("snapshot provider fails closed when neither direct nor inverse conversion quote is available", async () => {
  let now = Date.parse("2026-12-07T12:00:00.000Z");
  const input = marketInputs();
  const provider = createLiveSnapshotProvider({ getPrice: async symbol => { if (symbol === "EUR_USD") return input.price; throw new Error("unavailable"); }, getCandles: async () => input.candles, getAccount: async () => ({ id: "acct-1", balance: "250", NAV: "250", marginUsed: "0", currency: "GBP" }), getOpenTrades: async () => [{ id: "t-1", instrument: "EUR_USD", currentUnits: "100", openTime: "2026-12-07T11:00:00.000Z" }], clock: () => now });
  const snapshot = await provider.getMarketSnapshot("EUR_USD", "M5");
  const state = await provider.getCurrentState({ symbol: "EUR_USD", sourceSnapshotHash: snapshot.sourceSnapshotHash });
  await assert.rejects(() => provider.getRiskMarketData({ accountState: state.accountState, accountStateVersion: state.accountStateVersion, sourceSnapshotHash: snapshot.sourceSnapshotHash }), /conversion_pair_unavailable/);
});
