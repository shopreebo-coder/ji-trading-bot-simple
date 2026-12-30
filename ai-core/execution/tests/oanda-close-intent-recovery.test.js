"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createOandaCloseIntentRecovery } = require("../oanda-close-intent-recovery");

const intent = { intent_id: "I-1", trade_id: "T-1", transaction_cursor: "100", status: "UNKNOWN" };
const fill = { id: "102", type: "ORDER_FILL", tradesClosed: [{ tradeID: "T-1", units: "100" }] };

test("recovers one exact matching close fill after persisted cursor", async () => {
  const calls = [];
  const recovery = createOandaCloseIntentRecovery({
    getTransactionsSinceId: async cursor => { assert.equal(cursor, "100"); return { transactions: [{ id: "101", type: "ORDER_FILL", tradeOpened: { tradeID: "T-2" } }, fill], lastTransactionID: "102" }; },
    markConfirmed: async value => calls.push(["confirmed", value]),
    reconcileClose: async value => { calls.push(["reconcile", value]); return { status: "RECONCILED" }; },
  });
  const result = await recovery.recoverIntent(intent);
  assert.equal(result.status, "RECONCILED");
  assert.equal(result.transactionId, "102");
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1].transactionId, "102");
  assert.equal(calls[1][1].tradeId, "T-1");
});

test("does not guess when no matching transaction exists", async () => {
  let committed = false;
  const recovery = createOandaCloseIntentRecovery({ getTransactionsSinceId: async () => ({ transactions: [], lastTransactionID: "101" }), markConfirmed: async () => {}, reconcileClose: async () => { committed = true; } });
  assert.equal((await recovery.recoverIntent(intent)).status, "NOT_FOUND");
  assert.equal(committed, false);
});

test("blocks when multiple close fills match the same trade", async () => {
  const recovery = createOandaCloseIntentRecovery({ getTransactionsSinceId: async () => ({ transactions: [fill, { ...fill, id: "103" }], lastTransactionID: "103" }), markConfirmed: async () => assert.fail(), reconcileClose: async () => assert.fail() });
  assert.equal((await recovery.recoverIntent(intent)).status, "AMBIGUOUS");
});

test("blocks when transaction history exceeds configured safety limit", async () => {
  const recovery = createOandaCloseIntentRecovery({ maxTransactions: 1, getTransactionsSinceId: async () => ({ transactions: [fill, fill], lastTransactionID: "103" }), markConfirmed: async () => assert.fail(), reconcileClose: async () => assert.fail() });
  const result = await recovery.recoverIntent(intent);
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.reason, "transaction_history_exceeds_limit");
});

test("requires a valid pre-close cursor", async () => {
  const recovery = createOandaCloseIntentRecovery({ getTransactionsSinceId: async () => assert.fail(), markConfirmed: async () => {}, reconcileClose: async () => {} });
  assert.equal((await recovery.recoverIntent({ ...intent, transaction_cursor: null })).status, "BLOCKED");
});


test("does not mistake a partial trade reduction for a full close intent", async () => {
  const partial = { id: "104", type: "ORDER_FILL", tradeReduced: { tradeID: "T-1", units: "25" } };
  let confirmed = false;
  const recovery = createOandaCloseIntentRecovery({
    getTransactionsSinceId: async () => ({ transactions: [partial], lastTransactionID: "104" }),
    markConfirmed: async () => { confirmed = true; },
    reconcileClose: async () => assert.fail(),
  });
  const result = await recovery.recoverIntent(intent);
  assert.equal(result.status, "NOT_FOUND");
  assert.equal(confirmed, false);
});
