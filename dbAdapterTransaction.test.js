"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "forex-db-tx-"));
process.env.DATA_DIR = tempDir;
process.env.DATABASE_URL = "";
const { db, USE_PG } = require("../db-adapter");

test("SQLite transaction commits all writes atomically", async () => {
  assert.equal(USE_PG, false);
  await db.exec("CREATE TABLE IF NOT EXISTS tx_test (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL)");
  await db.transaction(async tx => {
    await tx.run("INSERT INTO tx_test (value) VALUES (?)", "one");
    await tx.run("INSERT INTO tx_test (value) VALUES (?)", "two");
  });
  assert.deepEqual((await db.all("SELECT value FROM tx_test ORDER BY id")).map(x => x.value), ["one", "two"]);
});

test("SQLite transaction rolls back every write when callback fails", async () => {
  await assert.rejects(db.transaction(async tx => {
    await tx.run("INSERT INTO tx_test (value) VALUES (?)", "rollback-me");
    throw new Error("forced_failure");
  }), /forced_failure/);
  assert.equal(await db.get("SELECT id FROM tx_test WHERE value = ?", "rollback-me"), null);
});

test("transaction requires a callback", async () => {
  await assert.rejects(db.transaction(null), /db_transaction_callback_required/);
});

test.after(() => {
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
});
