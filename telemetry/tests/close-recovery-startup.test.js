"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const {
  migrateCloseRecovery,
  beginCloseIntent,
  listPendingCloseIntents,
} = require("../close-recovery");
const { recoverPendingCloseIntents } = require("../close-recovery-startup");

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

async function seed(db, { intentId = "intent-1", tradeId = "trade-1", cursor = "100" } = {}) {
  await migrateCloseRecovery(db);
  await beginCloseIntent(db, { intentId, tradeId, transactionCursor: cursor });
}

const buildEvent = async ({ tradeId, transaction }) => ({
  type: "trade_close",
  tradeId,
  transactionId: String(transaction.id),
  symbol: transaction.instrument || null,
  reason: "RECOVERED_FROM_BROKER_HISTORY",
});

test("recovery commits only the exact ORDER_FILL tradesClosed match after cursor", async () => {
  const db = makeDb();
  try {
    await seed(db);
    const result = await recoverPendingCloseIntents({
      db,
      fetchTransactionsSince: async cursor => {
        assert.equal(cursor, "100");
        return {
          lastTransactionID: "104",
          transactions: [
            { id: "102", type: "ORDER_FILL", tradesClosed: [{ tradeID: "other-trade" }] },
            { id: "104", type: "ORDER_FILL", instrument: "EUR_USD", tradesClosed: [{ tradeID: "trade-1", units: "-100" }] },
          ],
        };
      },
      buildRecoveredEvent: buildEvent,
    });
    assert.equal(result.ok, true);
    assert.equal(result.recovered, 1);
    assert.equal((await db.get("SELECT status FROM ai_core_close_intents")).status, "COMMITTED");
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM events")).n, 1);
    assert.equal((await listPendingCloseIntents(db)).length, 0);
  } finally { db.close(); }
});

test("recovery leaves intent unresolved when no exact close fill exists", async () => {
  const db = makeDb();
  try {
    await seed(db);
    const result = await recoverPendingCloseIntents({
      db,
      fetchTransactionsSince: async () => ({
        lastTransactionID: "105",
        transactions: [
          { id: "105", type: "ORDER_FILL", tradeReduced: { tradeID: "trade-1" } },
        ],
      }),
      buildRecoveredEvent: buildEvent,
    });
    assert.equal(result.ok, false);
    assert.equal(result.unresolved, 1);
    assert.equal((await listPendingCloseIntents(db)).length, 1);
  } finally { db.close(); }
});

test("recovery leaves intent unresolved when broker history has multiple exact fills", async () => {
  const db = makeDb();
  try {
    await seed(db);
    const result = await recoverPendingCloseIntents({
      db,
      fetchTransactionsSince: async () => ({
        lastTransactionID: "107",
        transactions: [
          { id: "106", type: "ORDER_FILL", tradesClosed: [{ tradeID: "trade-1" }] },
          { id: "107", type: "ORDER_FILL", tradesClosed: [{ tradeID: "trade-1" }] },
        ],
      }),
      buildRecoveredEvent: buildEvent,
    });
    assert.equal(result.ok, false);
    assert.equal(result.results[0].reason, "MULTIPLE_EXACT_CLOSE_FILLS_FOUND");
    assert.equal((await listPendingCloseIntents(db)).length, 1);
  } finally { db.close(); }
});

test("recovery does not clear unresolved intent when broker lookup fails", async () => {
  const db = makeDb();
  try {
    await seed(db);
    const result = await recoverPendingCloseIntents({
      db,
      fetchTransactionsSince: async () => { throw new Error("temporary_network_error"); },
      buildRecoveredEvent: buildEvent,
    });
    assert.equal(result.ok, false);
    assert.equal(result.results[0].reason, "TRANSACTION_LOOKUP_FAILED");
    assert.equal((await listPendingCloseIntents(db)).length, 1);
  } finally { db.close(); }
});

test("recovery restores persisted snapshot and invokes post-commit callback once", async () => {
  const db = makeDb();
  let callbacks = 0;
  try {
    await migrateCloseRecovery(db);
    await beginCloseIntent(db, {
      intentId: "intent-snapshot",
      tradeId: "trade-snapshot",
      transactionCursor: "200",
      metadata: { closeEvent: { type: "trade_close", reason: "TIME EXIT" }, metrics: { pips: 1.2 } },
    });
    const result = await recoverPendingCloseIntents({
      db,
      fetchTransactionsSince: async () => ({
        lastTransactionID: "202",
        transactions: [{ id: "202", type: "ORDER_FILL", tradesClosed: [{ tradeID: "trade-snapshot" }] }],
      }),
      buildRecoveredEvent: async ({ metadata }) => {
        assert.equal(metadata.closeEvent.reason, "TIME EXIT");
        return metadata.closeEvent;
      },
      onCommitted: async ({ metadata }) => {
        assert.equal(metadata.metrics.pips, 1.2);
        callbacks++;
      },
    });
    assert.equal(result.ok, true);
    assert.equal(callbacks, 1);
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM events")).n, 1);
  } finally { db.close(); }
});
