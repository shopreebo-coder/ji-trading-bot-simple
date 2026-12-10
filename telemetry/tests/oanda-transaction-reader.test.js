"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createOandaTransactionReader } = require("../oanda-transaction-reader");

test("reader calls only the sinceid GET endpoint with the persisted cursor", async () => {
  const calls = [];
  const reader = createOandaTransactionReader({
    axios: {
      get: async (url, config) => {
        calls.push({ url, config });
        return { data: { transactions: [], lastTransactionID: "201" } };
      },
    },
    baseUrl: "https://api-fxpractice.oanda.com/",
    accountId: "account/123",
    headers: { Authorization: "Bearer test-token" },
    timeout: 4321,
  });
  const result = await reader("200");
  assert.deepEqual(result, { transactions: [], lastTransactionID: "201" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api-fxpractice.oanda.com/v3/accounts/account%2F123/transactions/sinceid");
  assert.deepEqual(calls[0].config.params, { id: "200" });
  assert.equal(calls[0].config.timeout, 4321);
});

test("reader rejects invalid cursors without making a request", async () => {
  let calls = 0;
  const reader = createOandaTransactionReader({
    axios: { get: async () => { calls++; return { data: {} }; } },
    baseUrl: "https://api-fxpractice.oanda.com",
    accountId: "account",
    headers: { Authorization: "Bearer test-token" },
  });
  await assert.rejects(() => reader("not-a-number"), /invalid_transaction_cursor/);
  assert.equal(calls, 0);
});

test("reader rejects malformed OANDA response", async () => {
  const reader = createOandaTransactionReader({
    axios: { get: async () => ({ data: { transactions: [] } }) },
    baseUrl: "https://api-fxpractice.oanda.com",
    accountId: "account",
    headers: { Authorization: "Bearer test-token" },
  });
  await assert.rejects(() => reader("200"), /invalid_response/);
});
