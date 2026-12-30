"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { createTelemetryCloseCommit, migrateTelemetryCloseCommit, beginCloseIntent, markCloseIntentResult } = require("../telemetry-close-commit");

function makeDb() {
  const raw = new DatabaseSync(":memory:");
  return {
    async exec(sql) { raw.exec(sql); },
    async all(sql, ...params) { return raw.prepare(sql).all(...params); },
    async get(sql, ...params) { return raw.prepare(sql).get(...params) ?? null; },
    async run(sql, ...params) { const r = raw.prepare(sql).run(...params); return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) }; },
    async transaction(fn) {
      raw.exec("BEGIN IMMEDIATE");
      const tx = { async get(sql, ...params) { return raw.prepare(sql).get(...params) ?? null; }, async run(sql, ...params) { const r = raw.prepare(sql).run(...params); return { changes: r.changes }; } };
      try { const result = await fn(tx); raw.exec("COMMIT"); return result; }
      catch (error) { raw.exec("ROLLBACK"); throw error; }
    },
    close() { raw.close(); },
  };
}

test("trade_close event and broker receipt persist exactly once", async () => {
  const db = makeDb(); let after = 0;
  try {
    await migrateTelemetryCloseCommit(db);
    const commit = createTelemetryCloseCommit({ db, botId: "TestBot", clock: () => "2026-12-08T12:00:00.000Z", afterCommit: async () => { after++; } });
    const input = { transactionId: "OANDA-TX-1", tradeId: "TRADE-1", closeKind: "FULL", event: { type: "trade_close", symbol: "EUR_USD", profitPips: 3.2 } };
    assert.equal((await commitTelemetry(commit, input)).committed, true);
    assert.equal((await commitTelemetry(commit, input)).duplicate, true);
    const rows = await db.all("SELECT ts, bot_id, type, symbol, data FROM events");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].type, "trade_close");
    assert.equal(rows[0].bot_id, "TestBot");
    assert.equal(JSON.parse(rows[0].data).transactionId, "OANDA-TX-1");
    assert.equal(after, 1);
  } finally { db.close(); }
});

async function commitTelemetry(commit, input) { return commit(input); }

test("invalid event rolls back the transaction receipt", async () => {
  const db = makeDb();
  try {
    await migrateTelemetryCloseCommit(db);
    const commit = createTelemetryCloseCommit({ db });
    await assert.rejects(commit({ transactionId: "OANDA-TX-2", tradeId: "TRADE-2", event: { type: "not_a_close" } }), /trade_close_event_required/);
    const receipts = await db.all("SELECT transaction_id FROM ai_core_close_commit_receipts");
    assert.equal(receipts.length, 0);
  } finally { db.close(); }
});


test("close intent is durable before broker submission and transitions once", async () => {
  const db = makeDb();
  try {
    await migrateTelemetryCloseCommit(db);
    await beginCloseIntent(db, { intentId: "intent-1", tradeId: "TRADE-9", transactionCursor: "123", clock: () => "2026-12-08T13:00:00.000Z" });
    const pending = await db.get("SELECT status, broker_transaction_id, transaction_cursor FROM ai_core_close_intents WHERE intent_id=?", "intent-1");
    assert.equal(pending.status, "SUBMITTING");
    assert.equal(pending.broker_transaction_id, null);
    assert.equal(pending.transaction_cursor, "123");
    await markCloseIntentResult(db, { intentId: "intent-1", status: "CONFIRMED", transactionId: "TX-9" });
    const confirmed = await db.get("SELECT status, broker_transaction_id FROM ai_core_close_intents WHERE intent_id=?", "intent-1");
    assert.equal(confirmed.status, "CONFIRMED");
    assert.equal(confirmed.broker_transaction_id, "TX-9");
    await assert.rejects(markCloseIntentResult(db, { intentId: "intent-1", status: "UNKNOWN", error: "late timeout" }), /close_intent_transition_conflict/);
  } finally { db.close(); }
});

test("close intent refuses broker boundary when intent persistence fails", async () => {
  const db = makeDb();
  try {
    await migrateTelemetryCloseCommit(db);
    await beginCloseIntent(db, { intentId: "intent-2", tradeId: "TRADE-2", transactionCursor: "124" });
    await assert.rejects(beginCloseIntent(db, { intentId: "intent-2", tradeId: "TRADE-2" }));
    const rows = await db.all("SELECT intent_id FROM ai_core_close_intents");
    assert.equal(rows.length, 1);
  } finally { db.close(); }
});


test("close intent can be durably recorded without cursor so a risk-reducing close is not suppressed", async () => {
  const db = makeDb();
  try {
    await migrateTelemetryCloseCommit(db);
    await beginCloseIntent(db, { intentId: "intent-no-cursor", tradeId: "TRADE-3", transactionCursor: null });
    const row = await db.get("SELECT status, transaction_cursor FROM ai_core_close_intents WHERE intent_id=?", "intent-no-cursor");
    assert.equal(row.status, "SUBMITTING");
    assert.equal(row.transaction_cursor, null);
  } finally { db.close(); }
});


test("history recovery can promote UNKNOWN intent to CONFIRMED but late UNKNOWN cannot overwrite it", async () => {
  const db = makeDb();
  try {
    await migrateTelemetryCloseCommit(db);
    await beginCloseIntent(db, { intentId: "intent-unknown", tradeId: "TRADE-4", transactionCursor: "200" });
    await markCloseIntentResult(db, { intentId: "intent-unknown", status: "UNKNOWN", error: "response timeout" });
    await markCloseIntentResult(db, { intentId: "intent-unknown", status: "CONFIRMED", transactionId: "201" });
    const row = await db.get("SELECT status, broker_transaction_id FROM ai_core_close_intents WHERE intent_id=?", "intent-unknown");
    assert.equal(row.status, "CONFIRMED");
    assert.equal(row.broker_transaction_id, "201");
    await assert.rejects(markCloseIntentResult(db, { intentId: "intent-unknown", status: "UNKNOWN", error: "late timeout" }), /close_intent_transition_conflict/);
  } finally { db.close(); }
});

test("telemetry migration adds transaction cursor to an existing close-intent table", async () => {
  const db = makeDb();
  try {
    await db.exec(`CREATE TABLE ai_core_close_intents (intent_id TEXT PRIMARY KEY, trade_id TEXT NOT NULL, status TEXT NOT NULL, broker_transaction_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT)`);
    await migrateTelemetryCloseCommit(db);
    const columns = await db.all("PRAGMA table_info(ai_core_close_intents)");
    assert.ok(columns.some(column => column.name === "transaction_cursor"));
  } finally { db.close(); }
});

test("unresolved close intent holds a per-trade guard until durable close commit", async () => {
  const db = makeDb();
  try {
    await migrateTelemetryCloseCommit(db);
    await beginCloseIntent(db, { intentId: "guard-1", tradeId: "TRADE-G", transactionCursor: "300" });
    await assert.rejects(
      beginCloseIntent(db, { intentId: "guard-2", tradeId: "TRADE-G", transactionCursor: "301" }),
      /UNIQUE constraint failed/,
    );
    await markCloseIntentResult(db, { intentId: "guard-1", status: "UNKNOWN", error: "timeout" });
    await assert.rejects(
      beginCloseIntent(db, { intentId: "guard-3", tradeId: "TRADE-G", transactionCursor: "302" }),
      /UNIQUE constraint failed/,
    );
    const commit = createTelemetryCloseCommit({ db });
    await commit({
      transactionId: "301", tradeId: "TRADE-G", closeKind: "FULL",
      event: { type: "trade_close", symbol: "EUR_USD" },
    });
    await beginCloseIntent(db, { intentId: "guard-4", tradeId: "TRADE-G", transactionCursor: "302" });
    const guard = await db.get("SELECT intent_id FROM ai_core_active_close_guards WHERE trade_id = ?", "TRADE-G");
    assert.equal(guard.intent_id, "guard-4");
  } finally { db.close(); }
});

test("failed close commit retains the per-trade guard", async () => {
  const db = makeDb();
  try {
    await migrateTelemetryCloseCommit(db);
    await beginCloseIntent(db, { intentId: "guard-fail", tradeId: "TRADE-F", transactionCursor: "400" });
    const commit = createTelemetryCloseCommit({ db });
    await assert.rejects(commit({
      transactionId: "401", tradeId: "TRADE-F", closeKind: "FULL",
      event: { type: "not_a_close" },
    }), /trade_close_event_required/);
    const guard = await db.get("SELECT intent_id FROM ai_core_active_close_guards WHERE trade_id = ?", "TRADE-F");
    assert.equal(guard.intent_id, "guard-fail");
    await assert.rejects(beginCloseIntent(db, { intentId: "guard-fail-2", tradeId: "TRADE-F", transactionCursor: "402" }));
  } finally { db.close(); }
});
