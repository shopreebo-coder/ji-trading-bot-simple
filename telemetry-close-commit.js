"use strict";

const { createIdempotentCloseCommit, migrateCloseCommitReceipts } = require("./idempotent-close-commit");

/**
 * Durable, exactly-once trade_close event writer.
 * The event row and OANDA transaction receipt are committed atomically.
 * `afterCommit` is intentionally outside the DB transaction and may contain
 * only rebuildable/in-memory effects (stats, maps, notifications).
 */
function createTelemetryCloseCommit({ db, botId = "BotA", clock = () => new Date().toISOString(), afterCommit = null }) {
  if (!db || typeof db.transaction !== "function" || typeof db.exec !== "function") {
    throw new TypeError("telemetry_close_database_required");
  }
  if (afterCommit !== null && typeof afterCommit !== "function") {
    throw new TypeError("telemetry_close_after_commit_must_be_function");
  }

  const commitDurable = createIdempotentCloseCommit({
    db,
    clock,
    apply: async (tx, evidence) => {
      const event = evidence.event;
      if (!event || event.type !== "trade_close") throw new Error("trade_close_event_required");
      const ts = event.timestamp || clock();
      const eventBotId = event.botId || botId;
      const data = JSON.stringify({ ...event, transactionId: evidence.transactionId, ts, botId: eventBotId });
      const inserted = await tx.run(
        "INSERT INTO events (ts, bot_id, type, symbol, data) VALUES (?, ?, ?, ?, ?) RETURNING id",
        ts, eventBotId, "trade_close", event.symbol || null, data,
      );
      await tx.run("DELETE FROM ai_core_active_close_guards WHERE trade_id = ?", evidence.tradeId);
      return { id: Number(inserted?.lastInsertRowid ?? inserted?.lastID ?? 0), ts, botId: eventBotId, type: "trade_close", symbol: event.symbol || null, data: { ...event, transactionId: evidence.transactionId, ts, botId: eventBotId } };
    },
  });

  return async function commitTelemetryClose({ transactionId, tradeId, closeKind = "FULL", event }) {
    const result = await commitDurable({ transactionId, tradeId, closeKind, event });
    if (result.committed && afterCommit) await afterCommit({ transactionId, tradeId, closeKind, event, row: result.applied });
    return result;
  };
}

async function migrateTelemetryCloseCommit(db) {
  await migrateCloseCommitReceipts(db);
  await db.exec(`
    CREATE TABLE IF NOT EXISTS ai_core_close_intents (
      intent_id TEXT PRIMARY KEY,
      trade_id TEXT NOT NULL,
      status TEXT NOT NULL,
      broker_transaction_id TEXT,
      transaction_cursor TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ai_core_close_intents_status
      ON ai_core_close_intents(status)
  `);
  // Backward-compatible migration for databases created before cursor capture.
  try { await db.exec('ALTER TABLE ai_core_close_intents ADD COLUMN transaction_cursor TEXT'); }
  catch (error) {
    const message = String(error?.message || error).toLowerCase();
    if (!message.includes('duplicate column') && !message.includes('already exists')) throw error;
  }
  await db.exec(`
    CREATE TABLE IF NOT EXISTS ai_core_active_close_guards (
      trade_id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      type TEXT NOT NULL,
      symbol TEXT,
      data TEXT NOT NULL
    )
  `);
}

async function beginCloseIntent(db, { intentId, tradeId, transactionCursor, clock = () => new Date().toISOString() }) {
  if (!db || !intentId || !tradeId) throw new Error("close_intent_identity_required");
  if (transactionCursor != null && !(typeof transactionCursor === 'string' && /^\d+$/.test(transactionCursor))) throw new Error('close_intent_transaction_cursor_invalid');
  const now = clock();
  const normalizedTradeId = String(tradeId);
  if (typeof db.transaction !== "function") throw new Error("close_intent_transaction_support_required");
  await db.transaction(async tx => {
    // A per-trade guard remains held through SUBMITTING, UNKNOWN and CONFIRMED
    // until the broker transaction is durably committed locally.
    await tx.run(
      "INSERT INTO ai_core_active_close_guards (trade_id, intent_id, created_at) VALUES (?, ?, ?) RETURNING trade_id",
      normalizedTradeId, intentId, now,
    );
    await tx.run(
      `INSERT INTO ai_core_close_intents (intent_id, trade_id, status, transaction_cursor, created_at, updated_at)
       VALUES (?, ?, 'SUBMITTING', ?, ?, ?) RETURNING intent_id`, intentId, normalizedTradeId, transactionCursor, now, now,
    );
  });
  return { intentId, tradeId: normalizedTradeId, transactionCursor, status: "SUBMITTING" };
}

async function markCloseIntentResult(db, { intentId, status, transactionId = null, error = null, clock = () => new Date().toISOString() }) {
  if (!db || !intentId || !["CONFIRMED", "UNKNOWN", "RESOLVED"].includes(status)) throw new Error("close_intent_result_invalid");
  if ((status === "CONFIRMED" || status === "RESOLVED") && !(typeof transactionId === "string" && transactionId.trim())) throw new Error("close_intent_transaction_id_required");
  const allowedPriorStates = status === "CONFIRMED" ? "('SUBMITTING', 'UNKNOWN')" : status === "RESOLVED" ? "('CONFIRMED')" : "('SUBMITTING')";
  const result = await db.run(
    `UPDATE ai_core_close_intents SET status=?, broker_transaction_id=?, error=?, updated_at=? WHERE intent_id=? AND status IN ${allowedPriorStates}`,
    status, transactionId, error ? String(error).slice(0, 500) : null, clock(), intentId,
  );
  if (Number(result?.changes || 0) !== 1) throw new Error("close_intent_transition_conflict");
  return { intentId, status, transactionId };
}

module.exports = { createTelemetryCloseCommit, migrateTelemetryCloseCommit, beginCloseIntent, markCloseIntentResult };
