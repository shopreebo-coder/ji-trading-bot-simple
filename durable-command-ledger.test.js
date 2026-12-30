"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { DurableCommandLedger } = require("../execution/durable-command-ledger");

function makeDb() {
  const raw = new DatabaseSync(":memory:");
  return {
    async exec(sql) { raw.exec(sql); },
    async get(sql, ...params) { return raw.prepare(sql).get(...params) ?? null; },
    async run(sql, ...params) {
      const result = raw.prepare(sql).run(...params);
      return { lastInsertRowid: Number(result.lastInsertRowid), changes: result.changes };
    },
    close() { raw.close(); },
  };
}
const command = { messageId: "message-1", action: "OPEN", units: 10, createdAt: "2026-12-07T12:00:00.000Z" };

test("durable ledger persists claims and suppresses duplicates across instances", async () => {
  const db = makeDb();
  try {
    const first = new DurableCommandLedger({ db });
    await first.migrate();
    assert.equal((await first.claim(command)).claimed, true);
    await first.mark(command.messageId, "SUBMITTING");

    const afterRestart = new DurableCommandLedger({ db });
    await afterRestart.migrate();
    const duplicate = await afterRestart.claim(command);
    assert.equal(duplicate.claimed, false);
    assert.equal(duplicate.status, "SUBMITTING");
    assert.equal((await afterRestart.get(command.messageId)).status, "SUBMITTING");
  } finally { db.close(); }
});

test("durable ledger rejects message id reuse with a different payload", async () => {
  const db = makeDb();
  try {
    const ledger = new DurableCommandLedger({ db });
    await ledger.migrate();
    await ledger.claim(command);
    await assert.rejects(() => ledger.claim({ ...command, units: 20 }), /message_id_reused_with_different_command/);
  } finally { db.close(); }
});

test("durable ledger fails closed until schema migration completes", async () => {
  const db = makeDb();
  try {
    const ledger = new DurableCommandLedger({ db });
    await assert.rejects(() => ledger.claim(command), /not_migrated/);
  } finally { db.close(); }
});
test("durable ledger reports unresolved submissions so Live can block new entries", async () => {
  const db = makeDb();
  try {
    const ledger = new DurableCommandLedger({ db });
    await ledger.migrate();
    assert.equal(await ledger.getUnresolvedCount(), 0);
    await ledger.claim(command);
    await ledger.mark(command.messageId, "UNKNOWN");
    assert.equal(await ledger.getUnresolvedCount(), 1);
    await ledger.mark(command.messageId, "FILLED");
    assert.equal(await ledger.getUnresolvedCount(), 0);
  } finally { db.close(); }
});
