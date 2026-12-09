"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const {
  migrateCloseRecovery,
  beginCloseIntent,
  markCloseIntentResult,
  commitTradeClose,
  listPendingCloseIntents,
} = require("../close-recovery");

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

test("close intent is durable, guarded, and committed exactly once", async () => {
  const db = makeDb();
  try {
    await migrateCloseRecovery(db);
    const started = await beginCloseIntent(db, {
      intentId: "intent-1",
      tradeId: "trade-7",
      transactionCursor: "cursor-100",
    });
    assert.equal(started.status, "SUBMITTING");
    assert.equal((await db.get("SELECT trade_id FROM ai_core_active_close_guards WHERE trade_id = ?", "trade-7")).trade_id, "trade-7");

    await assert.rejects(
      beginCloseIntent(db, { intentId: "intent-2", tradeId: "trade-7", transactionCursor: "cursor-100" }),
    );

    const confirmed = await markCloseIntentResult(db, {
      intentId: "intent-1",
      status: "CONFIRMED",
      transactionId: "tx-101",
    });
    assert.equal(confirmed.status, "CONFIRMED");

    const event = { type: "trade_close", symbol: "EUR_USD", profitPips: 2.4 };
    const first = await commitTradeClose(db, {
      intentId: "intent-1",
      tradeId: "trade-7",
      transactionId: "tx-101",
      event,
    });
    const duplicate = await commitTradeClose(db, {
      intentId: "intent-1",
      tradeId: "trade-7",
      transactionId: "tx-101",
      event,
    });
    assert.equal(first.duplicate, false);
    assert.equal(duplicate.duplicate, true);
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM events")).n, 1);
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM ai_core_close_commit_receipts")).n, 1);
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM ai_core_active_close_guards")).n, 0);
    assert.equal((await listPendingCloseIntents(db)).length, 0);
  } finally {
    db.close();
  }
});

test("close commit rejects a mismatched broker transaction", async () => {
  const db = makeDb();
  try {
    await migrateCloseRecovery(db);
    await beginCloseIntent(db, {
      intentId: "intent-2",
      tradeId: "trade-8",
      transactionCursor: "cursor-200",
    });
    await markCloseIntentResult(db, {
      intentId: "intent-2",
      status: "CONFIRMED",
      transactionId: "tx-201",
    });
    await assert.rejects(
      commitTradeClose(db, {
        intentId: "intent-2",
        tradeId: "trade-8",
        transactionId: "tx-wrong",
        event: { type: "trade_close" },
      }),
      /close_commit_confirmation_mismatch/,
    );
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM events")).n, 0);
  } finally {
    db.close();
  }
});

test("ambiguous result remains pending and cannot be committed", async () => {
  const db = makeDb();
  try {
    await migrateCloseRecovery(db);
    await beginCloseIntent(db, {
      intentId: "intent-3",
      tradeId: "trade-9",
      transactionCursor: "cursor-300",
    });
    await markCloseIntentResult(db, {
      intentId: "intent-3",
      status: "UNKNOWN",
      error: "timeout_after_submit",
    });
    assert.equal((await listPendingCloseIntents(db)).length, 1);
    await assert.rejects(
      commitTradeClose(db, {
        intentId: "intent-3",
        tradeId: "trade-9",
        transactionId: "tx-301",
        event: { type: "trade_close" },
      }),
      /close_commit_confirmation_mismatch/,
    );
  } finally {
    db.close();
  }
});
