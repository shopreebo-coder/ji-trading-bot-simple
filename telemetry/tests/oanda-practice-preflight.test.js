// Read-only Practice preflight tests; injected HTTP client, no broker network calls.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createOandaPracticePreflight } = require("../oanda-practice-preflight");

test("Practice preflight reads account summary and open trades without any write methods", async () => {
  const calls = [];
  const axios = {
    get: async (url, config) => {
      calls.push({ url, config });
      if (url.endsWith("/summary")) {
        return { data: { account: {
          id: "practice-123", currency: "GBP", balance: "2500.00",
          marginUsed: "125.00",
        } } };
      }
      return { data: { trades: [{ id: "trade-1" }] } };
    },
  };
  const run = createOandaPracticePreflight({
    axios, accountId: "practice-123", apiKey: "test-only-key", environment: "practice",
  });
  const result = await run();

  assert.deepEqual(result, {
    ok: true, environment: "practice", accountId: "practice-123",
    currency: "GBP", balance: 2500, marginUsed: 125,
    openTradeCount: 1, openTradeIds: ["trade-1"], readOnly: true,
  });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.config.headers.Authorization === "Bearer test-only-key"));
  assert.ok(calls.every(call => call.url.startsWith("https://api-fxpractice.oanda.com/")));
});

test("Practice preflight refuses Live before making any network request", () => {
  let called = false;
  const axios = { get: async () => { called = true; } };
  assert.throws(() => createOandaPracticePreflight({
    axios, accountId: "live-123", apiKey: "test-only-key", environment: "live",
  }), { message: "practice_preflight_refuses_live_environment" });
  assert.equal(called, false);
});

test("Practice preflight rejects account identity mismatch", async () => {
  const axios = {
    get: async url => url.endsWith("/summary")
      ? { data: { account: { id: "different-account", balance: "1000", marginUsed: "0" } } }
      : { data: { trades: [] } },
  };
  const run = createOandaPracticePreflight({
    axios, accountId: "practice-123", apiKey: "test-only-key", environment: "practice",
  });
  await assert.rejects(run(), { message: "practice_preflight_account_identity_mismatch" });
});

test("Practice preflight rejects unavailable account or position data", async () => {
  const axios = { get: async url => url.endsWith("/summary")
    ? { data: { account: { id: "practice-123", balance: "1000", marginUsed: "0" } } }
    : { data: { trades: null } } };
  const run = createOandaPracticePreflight({
    axios, accountId: "practice-123", apiKey: "test-only-key", environment: "practice",
  });
  await assert.rejects(run(), { message: "invalid_open_trades_response" });
});

// CI coverage includes the Practice-only read-only account checks.
