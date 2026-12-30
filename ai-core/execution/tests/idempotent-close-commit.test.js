"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { migrateCloseCommitReceipts, createIdempotentCloseCommit } = require("../idempotent-close-commit");

function makeDb() {
  const raw = new DatabaseSync(":memory:");
  return {
    async exec(sql) { raw.exec(sql); },
    async get(sql, ...params) { return raw.prepare(sql).get(...params) ?? null; },
    async run(sql, ...params) { const r = raw.prepare(sql).run(...params); return { changes: r.changes }; },
    async transaction(fn) {
      raw.exec("BEGIN IMMEDIATE");
      const tx = {
        async get(sql, ...params) { return raw.prepare(sql).get(...params) ?? null; },
        async run(sql, ...params) { const r = raw.prepare(sql).run(...params); return { changes: r.changes }; },
      };
      try { const result = await fn(tx); raw.exec("COMMIT"); return result; }
      catch (e) { raw.exec("ROLLBACK"); throw e; }
    },
    close() { raw.close(); },
  };
}

test("durable close commit applies once per OANDA transaction ID", async () => {
  const db = makeDb(); let applied = 0;
  try {
    await migrateCloseCommitReceipts(db);
    const commit = createIdempotentCloseCommit({ db, apply: async tx => {
      applied++;
      await tx.run("INSERT INTO durable_close_effects (transaction_id) VALUES (?)", "TX-1");
    } });
    await db.exec("CREATE TABLE durable_close_effects (transaction_id TEXT PRIMARY KEY)");
    const evidence = { transactionId: "TX-1", tradeId: "T-1", closeKind: "FULL" };
    assert.equal((await commit(evidence)).committed, true);
    assert.equal((await commit(evidence)).duplicate, true);
    assert.equal(applied, 1);
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM durable_close_effects")).n, 1);
  } finally { db.close(); }
});

test("transaction rolls back receipt if durable bookkeeping fails", async () => {
  const db = makeDb();
  try {
    await migrateCloseCommitReceipts(db);
    const commit = createIdempotentCloseCommit({ db, apply: async () => { throw new Error("write_failed"); } });
    await assert.rejects(commit({ transactionId: "TX-2", tradeId: "T-2", closeKind: "FULL" }), /write_failed/);
    assert.equal(await db.get("SELECT transaction_id FROM ai_core_close_commit_receipts WHERE transaction_id = ?", "TX-2"), null);
  } finally { db.close(); }
});
