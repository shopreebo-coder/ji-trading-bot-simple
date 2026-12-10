// Live preflight contract tests; mocked HTTP client, no broker network calls or orders.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createOandaLivePreflight } = require("../oanda-live-preflight");

test("Live preflight reads account summary and open trades using GET only", async () => {
  const calls = [];
  const axios = {
    get: async (url, config) => {
      calls.push({ method: "GET", url, config });
      if (url.endsWith("/summary")) {
        return { data: { account: {
          id: "live-123", currency: "GBP", balance: "20.00", marginUsed: "0.00",
        } } };
      }
      return { data: { trades: [{ id: "live-trade-1" }] } };
    },
  };
  const run = createOandaLivePreflight({
    axios, accountId: "live-123", apiKey: "test-only-key", environment: "live",
  });
  const result = await run();

  assert.deepEqual(result, {
    ok: true, environment: "live", accountId: "live-123",
    currency: "GBP", balance: 20, marginUsed: 0,
    openTradeCount: 1, openTradeIds: ["live-trade-1"],
    readOnly: true, ordersSubmitted: false,
  });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.method === "GET"));
  assert.ok(calls.every(call => call.url.startsWith("https://api-fxtrade.oanda.com/")));
  assert.ok(calls.every(call => call.config.headers.Authorization === "Bearer test-only-key"));
});

test("Live preflight refuses Practice before making any network request", () => {
  let called = false;
  const axios = { get: async () => { called = true; } };
  assert.throws(() => createOandaLivePreflight({
    axios, accountId: "live-123", apiKey: "test-only-key", environment: "practice",
  }), { message: "live_preflight_requires_live_environment" });
  assert.equal(called, false);
});

test("Live preflight rejects account identity mismatch", async () => {
  const axios = { get: async () => ({
    data: { account: { id: "another-account", balance: "20", marginUsed: "0" } },
  }) };
  const run = createOandaLivePreflight({
    axios, accountId: "live-123", apiKey: "test-only-key", environment: "live",
  });
  await assert.rejects(run(), { message: "live_preflight_account_identity_mismatch" });
});

test("Live preflight rejects unavailable open-position data", async () => {
  const axios = { get: async url => url.endsWith("/summary")
    ? { data: { account: { id: "live-123", balance: "20", marginUsed: "0" } } }
    : { data: { trades: null } } };
  const run = createOandaLivePreflight({
    axios, accountId: "live-123", apiKey: "test-only-key", environment: "live",
  });
  await assert.rejects(run(), { message: "invalid_open_trades_response" });
});
