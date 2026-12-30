"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { createOandaCloseRecoveryRuntime } = require("../oanda-close-recovery-runtime");
const { migrateTelemetryCloseCommit, beginCloseIntent, markCloseIntentResult, createTelemetryCloseCommit } = require("../telemetry-close-commit");

function makeDb() {
  const raw = new DatabaseSync(":memory:");
  return {
    async exec(sql) { raw.exec(sql); },
    async all(sql, ...args) { return raw.prepare(sql).all(...args); },
    async get(sql, ...args) { return raw.prepare(sql).get(...args) ?? null; },
    async run(sql, ...args) { const r = raw.prepare(sql).run(...args); return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) }; },
    async transaction(fn) {
      raw.exec("BEGIN IMMEDIATE");
      const tx = { async get(sql, ...args) { return raw.prepare(sql).get(...args) ?? null; }, async run(sql, ...args) { const r = raw.prepare(sql).run(...args); return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) }; } };
      try { const out = await fn(tx); raw.exec("COMMIT"); return out; } catch (e) { raw.exec("ROLLBACK"); throw e; }
    }, close() { raw.close(); },
  };
}

test("runtime resolves an UNKNOWN close from OANDA history and commits durable recovery event once", async () => {
  const db = makeDb();
  try {
    await migrateTelemetryCloseCommit(db);
    await beginCloseIntent(db, { intentId: "I-10", tradeId: "T-10", transactionCursor: "500" });
    let confirmedId = null;
    const markCloseIntentConfirmed = async ({ intentId, transactionId }) => {
      confirmedId = transactionId;
      await markCloseIntentResult(db, { intentId, status: "CONFIRMED", transactionId });
    };
    const eventCommit = createTelemetryCloseCommit({ db });
    const oanda = {
      async getTransactionsSinceId(id) { assert.equal(id, "500"); return { transactions: [{ id: "501", type: "ORDER_FILL", tradesClosed: [{ tradeID: "T-10", units: "100" }], instrument: "EUR_USD", pl: "2.50", price: "1.1000", units: "-100", time: "2026-12-08T13:00:00Z" }], lastTransactionID: "501" }; },
      async getTransaction(id) { return { id, type: "ORDER_FILL", tradesClosed: [{ tradeID: "T-10", units: "100" }], instrument: "EUR_USD", pl: "2.50", price: "1.1000", units: "-100", time: "2026-12-08T13:00:00Z" }; },
      async getOpenTrades() { return []; },
    };
    const getSnapshot = async () => {
      const intents = await db.all("SELECT intent_id, trade_id, status, broker_transaction_id, transaction_cursor FROM ai_core_close_intents WHERE status IN ('SUBMITTING','UNKNOWN') OR (status='CONFIRMED' AND NOT EXISTS (SELECT 1 FROM ai_core_close_commit_receipts r WHERE r.transaction_id=ai_core_close_intents.broker_transaction_id))");
      const unresolved = await db.get("SELECT COUNT(*) AS total FROM ai_core_close_intents WHERE status IN ('SUBMITTING','UNKNOWN') OR (status='CONFIRMED' AND NOT EXISTS (SELECT 1 FROM ai_core_close_commit_receipts r WHERE r.transaction_id=ai_core_close_intents.broker_transaction_id))");
      const committing = await db.get("SELECT COUNT(*) AS total FROM ai_core_broker_reconciliation WHERE status='COMMITTING'");
      return { intents, unresolvedTotal: Number(unresolved.total), truncated: false, committingReconciliations: Number(committing?.total || 0) };
    };
    const runtime = createOandaCloseRecoveryRuntime({ db, oanda, commitTradeClose: eventCommit, getCloseRecoverySnapshot: getSnapshot, markCloseIntentConfirmed, enabled: true });
    const state = await runtime.run();
    assert.equal(state.ready, true);
    assert.equal(confirmedId, "501");
    const events = await db.all("SELECT type, data FROM events WHERE type='trade_close'");
    assert.equal(events.length, 1);
    const event = JSON.parse(events[0].data);
    assert.equal(event.recoveredFromBrokerHistory, true);
    assert.equal(event.realizedPnl, 2.5);
    const receipt = await db.get("SELECT transaction_id FROM ai_core_close_commit_receipts WHERE transaction_id='501'");
    assert.ok(receipt);
  } finally { db.close(); }
});
