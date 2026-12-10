"use strict";

/**
 * Durable, idempotent close bookkeeping.
 *
 * This module never submits broker orders. The caller must:
 *  1) obtain a broker transaction cursor,
 *  2) persist beginCloseIntent(),
 *  3) only then submit one close request,
 *  4) persist the exact broker confirmation,
 *  5) call commitTradeClose().
 *
 * Ambiguous broker outcomes remain UNKNOWN and must be reconciled from broker
 * transactions; they must never trigger an automatic close retry.
 */

function required(value, name) {
  if (value === undefined || value === null || String(value).trim() === "") {
    throw new Error(`close_recovery_missing_${name}`);
  }
  return String(value);
}

async function withTransaction(db, work) {
  if (db?._pool?.connect) {
    const client = await db._pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work({
        run: async (sql, values = []) => { let i = 0; return client.query(sql.replace(/\?/g, () => `$${++i}`), values); },
        query: (sql, values = []) => client.query(sql, values),
      });
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  if (db?._raw) {
    const raw = db._raw;
    raw.exec("BEGIN IMMEDIATE");
    try {
      const result = await work({
        query: async (sql, values = []) => raw.prepare(sql).all(...values),
        run: async (sql, values = []) => raw.prepare(sql).run(...values),
      });
      raw.exec("COMMIT");
      return result;
    } catch (error) {
      try { raw.exec("ROLLBACK"); } catch (_) {}
      throw error;
    }
  }
  throw new Error("close_recovery_transaction_adapter_unavailable");
}

async function migrateCloseRecovery(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      type TEXT NOT NULL,
      symbol TEXT,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_core_close_intents (
      intent_id TEXT PRIMARY KEY,
      trade_id TEXT NOT NULL,
      transaction_cursor TEXT NOT NULL,
      status TEXT NOT NULL,
      broker_transaction_id TEXT,
      error TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_close_intents_status
      ON ai_core_close_intents(status);
    CREATE INDEX IF NOT EXISTS idx_ai_close_intents_trade
      ON ai_core_close_intents(trade_id);
    CREATE TABLE IF NOT EXISTS ai_core_active_close_guards (
      trade_id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_core_close_commit_receipts (
      broker_transaction_id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL UNIQUE,
      trade_id TEXT NOT NULL,
      committed_at TEXT NOT NULL
    );
  `);
  // Additive migration for databases created before close snapshots were persisted.
  if (db?._pool?.query) {
    await db._pool.query("ALTER TABLE ai_core_close_intents ADD COLUMN IF NOT EXISTS metadata_json TEXT");
  } else if (db?._raw) {
    const columns = db._raw.prepare("PRAGMA table_info(ai_core_close_intents)").all();
    if (!columns.some(column => column.name === "metadata_json")) {
      db._raw.exec("ALTER TABLE ai_core_close_intents ADD COLUMN metadata_json TEXT");
    }
  } else {
    throw new Error("close_recovery_schema_adapter_unavailable");
  }
  return { ok: true };
}

async function beginCloseIntent(db, input) {
  const intentId = required(input?.intentId, "intent_id");
  const tradeId = required(input?.tradeId, "trade_id");
  const cursor = required(input?.transactionCursor, "transaction_cursor");
  const now = new Date().toISOString();

  return withTransaction(db, async tx => {
    const existing = await tx.query(
      "SELECT intent_id, trade_id, status FROM ai_core_close_intents WHERE intent_id = ?",
      [intentId],
    );
    if (existing.rows ? existing.rows.length : existing.length) {
      const row = existing.rows ? existing.rows[0] : existing[0];
      if (row.trade_id && String(row.trade_id) !== tradeId) throw new Error("close_intent_id_collision");
      return { ok: true, duplicate: true, status: row.status };
    }

    await tx.run(
      "INSERT INTO ai_core_active_close_guards (trade_id, intent_id, created_at) VALUES (?, ?, ?)",
      [tradeId, intentId, now],
    );
    await tx.run(
      "INSERT INTO ai_core_close_intents (intent_id, trade_id, transaction_cursor, status, metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'SUBMITTING', ?, ?, ?)",
      [intentId, tradeId, cursor, JSON.stringify(input?.metadata ?? {}), now, now],
    );
    return { ok: true, duplicate: false, status: "SUBMITTING" };
  });
}

async function markCloseIntentResult(db, input) {
  const intentId = required(input?.intentId, "intent_id");
  const status = required(input?.status, "status");
  if (!["CONFIRMED", "UNKNOWN"].includes(status)) throw new Error("close_intent_invalid_status");
  const transactionId = input?.transactionId == null ? null : String(input.transactionId);
  if (status === "CONFIRMED" && !transactionId) throw new Error("close_confirmation_missing_transaction_id");
  const now = new Date().toISOString();

  const result = await db.run(
    "UPDATE ai_core_close_intents SET status = ?, broker_transaction_id = ?, error = ?, updated_at = ? WHERE intent_id = ? AND status IN ('SUBMITTING', 'UNKNOWN')",
    status, transactionId, input?.error == null ? null : String(input.error), now, intentId,
  );
  if (!result.changes) {
    const row = await db.get("SELECT status, broker_transaction_id FROM ai_core_close_intents WHERE intent_id = ?", intentId);
    if (!row) throw new Error("close_intent_not_found");
    if (row.status === status && (row.broker_transaction_id || null) === transactionId) {
      return { ok: true, duplicate: true, status: row.status };
    }
    throw new Error("close_intent_state_conflict");
  }
  return { ok: true, duplicate: false, status };
}

async function commitTradeClose(db, input) {
  const intentId = required(input?.intentId, "intent_id");
  const tradeId = required(input?.tradeId, "trade_id");
  const transactionId = required(input?.transactionId, "transaction_id");
  const event = input?.event;
  if (!event || typeof event !== "object" || event.type !== "trade_close") {
    throw new Error("close_commit_event_invalid");
  }
  const now = new Date().toISOString();

  return withTransaction(db, async tx => {
    const receipts = await tx.query(
      "SELECT intent_id, trade_id FROM ai_core_close_commit_receipts WHERE broker_transaction_id = ?",
      [transactionId],
    );
    const receiptRows = receipts.rows || receipts;
    if (receiptRows.length) {
      const receipt = receiptRows[0];
      if (receipt.intent_id !== intentId || String(receipt.trade_id) !== tradeId) {
        throw new Error("close_commit_transaction_collision");
      }
      return { ok: true, duplicate: true, transactionId };
    }

    const intents = await tx.query(
      "SELECT status, broker_transaction_id, trade_id FROM ai_core_close_intents WHERE intent_id = ?",
      [intentId],
    );
    const intentRows = intents.rows || intents;
    const intent = intentRows[0];
    if (!intent || intent.status !== "CONFIRMED" || String(intent.trade_id) !== tradeId ||
        String(intent.broker_transaction_id) !== transactionId) {
      throw new Error("close_commit_confirmation_mismatch");
    }

    const ts = event.timestamp || now;
    const botId = event.botId || process.env.BOT_ID || "BotA";
    await tx.run(
      "INSERT INTO events (ts, bot_id, type, symbol, data) VALUES (?, ?, ?, ?, ?)",
      [ts, botId, "trade_close", event.symbol || null, JSON.stringify({ ...event, ts, botId, tradeId, transactionId })],
    );
    await tx.run(
      "INSERT INTO ai_core_close_commit_receipts (broker_transaction_id, intent_id, trade_id, committed_at) VALUES (?, ?, ?, ?)",
      [transactionId, intentId, tradeId, now],
    );
    await tx.run(
      "UPDATE ai_core_close_intents SET status = 'COMMITTED', updated_at = ? WHERE intent_id = ?",
      [now, intentId],
    );
    await tx.run(
      "DELETE FROM ai_core_active_close_guards WHERE trade_id = ? AND intent_id = ?",
      [tradeId, intentId],
    );
    return { ok: true, duplicate: false, transactionId };
  });
}

async function listPendingCloseIntents(db) {
  return db.all(
    "SELECT intent_id, trade_id, transaction_cursor, status, broker_transaction_id, metadata_json, created_at, updated_at FROM ai_core_close_intents WHERE status IN ('SUBMITTING', 'UNKNOWN', 'CONFIRMED') ORDER BY created_at ASC",
  );
}

module.exports = {
  migrateCloseRecovery,
  beginCloseIntent,
  markCloseIntentResult,
  commitTradeClose,
  listPendingCloseIntents,
};
