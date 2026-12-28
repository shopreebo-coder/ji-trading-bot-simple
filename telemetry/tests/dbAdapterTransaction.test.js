"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "forex-db-adapter-tx-"));
process.env.DATA_DIR = dataDir;
delete process.env.DATABASE_URL;
const { db } = require("../db-adapter");

test("SQLite transaction commits all writes", async () => {
  await db.exec("CREATE TABLE tx_probe (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL)");
  await db.transaction(async tx => {
    await tx.run("INSERT INTO tx_probe (value) VALUES (?)", "first");
    await tx.run("INSERT INTO tx_probe (value) VALUES (?)", "second");
  });
  assert.deepEqual((await db.all("SELECT value FROM tx_probe ORDER BY id")).map(row => row.value), ["first", "second"]);
});

test("SQLite transaction rolls back all writes after an error", async () => {
  await assert.rejects(db.transaction(async tx => {
    await tx.run("INSERT INTO tx_probe (value) VALUES (?)", "rolled-back");
    throw new Error("forced_rollback");
  }), /forced_rollback/);
  assert.equal(await db.get("SELECT id FROM tx_probe WHERE value = ?", "rolled-back"), null);
});

test("unrelated SQLite writes cannot interleave with an async transaction", async () => {
  let entered;
  const hasEntered = new Promise(resolve => { entered = resolve; });
  let release;
  const hold = new Promise(resolve => { release = resolve; });

  const transaction = db.transaction(async tx => {
    await tx.run("INSERT INTO tx_probe (value) VALUES (?)", "tx-before");
    entered();
    await hold;
    await tx.run("INSERT INTO tx_probe (value) VALUES (?)", "tx-after");
  });

  await hasEntered;
  const outsideWrite = db.run("INSERT INTO tx_probe (value) VALUES (?)", "outside");
  release();
  await transaction;
  await outsideWrite;

  const values = (await db.all(
    "SELECT value FROM tx_probe WHERE value IN (?, ?, ?) ORDER BY id",
    "tx-before", "tx-after", "outside",
  )).map(row => row.value);
  assert.deepEqual(values, ["tx-before", "tx-after", "outside"]);
});

test("transaction rejects a missing callback", async () => {
  await assert.rejects(db.transaction(null), /db_transaction_callback_required/);
});

test("SQLite run supports INSERT RETURNING rows inside and outside transactions", async () => {
  const outside = await db.run("INSERT INTO tx_probe (value) VALUES (?) RETURNING id, value", "returning-outside");
  assert.equal(outside.changes, 1);
  assert.equal(outside.rows[0].value, "returning-outside");
  const inside = await db.transaction(tx =>
    tx.run("INSERT INTO tx_probe (value) VALUES (?) RETURNING id, value", "returning-inside")
  );
  assert.equal(inside.changes, 1);
  assert.equal(inside.rows[0].value, "returning-inside");
});
