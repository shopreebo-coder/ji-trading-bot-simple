"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "forex-close-lifecycle-"));
process.env.DATA_DIR = dataDir;
delete process.env.DATABASE_URL;
const { db } = require("../db-adapter");
const lifecycle = require("../ai-core-close-lifecycle");

test("close lifecycle migrates and creates a durable close intent", async () => {
  await lifecycle.migrateTelemetryCloseLifecycle(db);
  const intent = await lifecycle.beginCloseIntent(db, {
    intentId: "intent-100", tradeId: "trade-100", transactionCursor: "900",
  });
  assert.equal(intent.status, "SUBMITTING");
  const row = await db.get("SELECT status, transaction_cursor FROM ai_core_close_intents WHERE intent_id = ?", "intent-100");
  assert.equal(row.status, "SUBMITTING");
  assert.equal(row.transaction_cursor, "900");
});

test("a second close intent for the same trade is rejected", async () => {
  await assert.rejects(
    lifecycle.beginCloseIntent(db, { intentId: "intent-101", tradeId: "trade-100" }),
    /UNIQUE|unique|constraint/i,
  );
});

test("close intent transitions are constrained and record broker confirmation", async () => {
  await lifecycle.markCloseIntentResult(db, { intentId: "intent-100", status: "CONFIRMED", transactionId: "901" });
  const row = await db.get("SELECT status, broker_transaction_id FROM ai_core_close_intents WHERE intent_id = ?", "intent-100");
  assert.equal(row.status, "CONFIRMED");
  assert.equal(row.broker_transaction_id, "901");
  await assert.rejects(
    lifecycle.markCloseIntentResult(db, { intentId: "intent-100", status: "UNKNOWN" }),
    /transition_conflict/,
  );
});

test("confirmed close event is committed once and releases the trade guard", async () => {
  const commit = lifecycle.createTelemetryCloseCommit({ db });
  const evidence = {
    transactionId: "901", tradeId: "trade-100", closeKind: "FULL",
    event: { type: "trade_close", tradeId: "trade-100", symbol: "EUR_USD", timestamp: "2026-12-28T12:00:00.000Z" },
  };
  const first = await commit(evidence);
  const duplicate = await commit(evidence);
  assert.equal(first.committed, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(await db.get("SELECT trade_id FROM ai_core_active_close_guards WHERE trade_id = ?", "trade-100"), null);
  assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM events WHERE type = 'trade_close'"))?.n), 1);
});

test("a broker transaction id cannot be reused for a different trade", async () => {
  const commit = lifecycle.createTelemetryCloseCommit({ db });
  await assert.rejects(commit({
    transactionId: "901", tradeId: "different-trade", closeKind: "FULL",
    event: { type: "trade_close", tradeId: "different-trade", symbol: "EUR_USD" },
  }), /identity_conflict/);
});
