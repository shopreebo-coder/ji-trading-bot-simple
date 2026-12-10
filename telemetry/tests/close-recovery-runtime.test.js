"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { createCloseRecoveryRuntime } = require("../close-recovery-runtime");
const { beginCloseIntent } = require("../close-recovery");

function makeDb() {
  const raw = new DatabaseSync(":memory:");
  return {
    _raw: raw,
    exec: async sql => raw.exec(sql),
    all: async (sql, ...params) => raw.prepare(sql).all(...params),
    get: async (sql, ...params) => raw.prepare(sql).get(...params) ?? null,
    run: async (sql, ...params) => {
      const result = raw.prepare(sql).run(...params);
      return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
    },
    close: () => raw.close(),
  };
}

test("runtime blocks close when pre-close transaction cursor is unavailable", async () => {
  const db = makeDb();
  let submitted = 0;
  const runtime = createCloseRecoveryRuntime({
    db,
    getTransactionCursor: async () => { throw new Error("account_read_failed"); },
    submitClose: async () => { submitted++; },
    verifyCloseFill: async () => ({ confirmed: true, transactionId: "tx-1" }),
    buildCloseEvent: async () => ({ type: "trade_close" }),
  });
  try {
    await runtime.initialize();
    const result = await runtime.close({ tradeId: "trade-1" });
    assert.equal(result.status, "BLOCKED");
    assert.equal(submitted, 0);
  } finally { db.close(); }
});

test("runtime records ambiguous submit outcome and never retries", async () => {
  const db = makeDb();
  let submitted = 0;
  const runtime = createCloseRecoveryRuntime({
    db,
    getTransactionCursor: async () => "cursor-10",
    submitClose: async () => { submitted++; throw new Error("network_timeout"); },
    verifyCloseFill: async () => ({ confirmed: true, transactionId: "tx-11" }),
    buildCloseEvent: async () => ({ type: "trade_close" }),
  });
  try {
    await runtime.initialize();
    const first = await runtime.close({ tradeId: "trade-2" });
    assert.equal(first.status, "UNKNOWN");
    assert.equal(submitted, 1);
    const pending = await db.all("SELECT status FROM ai_core_close_intents");
    assert.equal(pending.length, 1);
    assert.equal(pending[0].status, "UNKNOWN");
  } finally { db.close(); }
});

test("runtime persists exact confirmation before reporting committed", async () => {
  const db = makeDb();
  const runtime = createCloseRecoveryRuntime({
    db,
    getTransactionCursor: async () => "cursor-20",
    submitClose: async tradeId => ({ tradeId }),
    verifyCloseFill: async ({ tradeId }) => ({ confirmed: true, tradeId, transactionId: "tx-21" }),
    buildCloseEvent: async () => ({ type: "trade_close", symbol: "EUR_USD" }),
  });
  try {
    await runtime.initialize();
    const result = await runtime.close({ tradeId: "trade-3", reason: "test" });
    assert.equal(result.status, "COMMITTED");
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM events")).n, 1);
    assert.equal((await db.get("SELECT status FROM ai_core_close_intents")).status, "COMMITTED");
  } finally { db.close(); }
});

test("runtime blocks duplicate close for the same trade but permits another managed trade", async () => {
  const db = makeDb();
  let submitted = 0;
  const runtime = createCloseRecoveryRuntime({
    db,
    getTransactionCursor: async () => "cursor-30",
    submitClose: async () => { submitted++; throw new Error("network_timeout"); },
    verifyCloseFill: async () => ({ confirmed: true, transactionId: "tx-31" }),
    buildCloseEvent: async () => ({ type: "trade_close" }),
  });
  try {
    await runtime.initialize();
    await beginCloseIntent(db, {
      intentId: "pending-intent",
      tradeId: "trade-pending",
      transactionCursor: "cursor-29",
      metadata: { closeEvent: { type: "trade_close", reason: "PROFIT PROTECTION" } },
    });
    const sameTrade = await runtime.close({ tradeId: "trade-pending" });
    assert.equal(sameTrade.status, "BLOCKED");
    assert.equal(sameTrade.reason, "TRADE_CLOSE_UNRESOLVED");
    const otherTrade = await runtime.close({ tradeId: "trade-other" });
    assert.equal(otherTrade.status, "UNKNOWN");
    assert.equal(submitted, 1);
    const persisted = await db.get("SELECT metadata_json FROM ai_core_close_intents WHERE intent_id = ?", "pending-intent");
    assert.deepEqual(JSON.parse(persisted.metadata_json), { closeEvent: { type: "trade_close", reason: "PROFIT PROTECTION" } });
  } finally { db.close(); }
});
