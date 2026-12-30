"use strict";

const { commandFingerprint } = require("./command-contract");

/**
 * Durable idempotency ledger backed by the FOREX ENGINE database adapter.
 * Rows are intentionally retained: deleting old IDs would permit a delayed
 * replay to submit the same broker command again after a restart.
 */
class DurableCommandLedger {
  constructor({ db }) {
    if (!db || typeof db.exec !== "function" || typeof db.run !== "function" || typeof db.get !== "function") {
      throw new TypeError("durable_command_ledger_database_required");
    }
    this.db = db;
    this.ready = false;
  }

  async migrate() {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_core_command_ledger (
        message_id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_core_command_ledger_status
        ON ai_core_command_ledger(status)
    `);
    this.ready = true;
    return true;
  }

  async claim(command, nowMs = Date.now()) {
    if (!this.ready) throw new Error("durable_command_ledger_not_migrated");
    const fingerprint = commandFingerprint(command);
    const now = new Date(nowMs).toISOString();
    const inserted = await this.db.run(
      "INSERT INTO ai_core_command_ledger (message_id, fingerprint, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(message_id) DO NOTHING RETURNING message_id",
      command.messageId, fingerprint, "CLAIMED", now, now,
    );
    if (Number(inserted?.changes || 0) > 0) return { claimed: true, status: "CLAIMED", fingerprint };
    const existing = await this.db.get(
      "SELECT fingerprint, status FROM ai_core_command_ledger WHERE message_id = ?",
      command.messageId,
    );
    if (!existing) throw new Error("durable_command_ledger_claim_unresolved");
    if (existing.fingerprint !== fingerprint) throw new Error("message_id_reused_with_different_command");
    return { claimed: false, status: existing.status, fingerprint };
  }

  async mark(messageId, status) {
    if (!this.ready) throw new Error("durable_command_ledger_not_migrated");
    const result = await this.db.run(
      "UPDATE ai_core_command_ledger SET status = ?, updated_at = ? WHERE message_id = ?",
      String(status).toUpperCase(), new Date().toISOString(), messageId,
    );
    if (Number(result?.changes || 0) !== 1) throw new Error("durable_command_ledger_message_not_found");
    return String(status).toUpperCase();
  }

  async getUnresolvedCount() {
    if (!this.ready) throw new Error("durable_command_ledger_not_migrated");
    const row = await this.db.get("SELECT COUNT(*) AS n FROM ai_core_command_ledger WHERE status IN ('SUBMITTING','UNKNOWN')");
    return Number(row?.n || 0);
  }

  async get(messageId) {
    if (!this.ready) throw new Error("durable_command_ledger_not_migrated");
    const row = await this.db.get(
      "SELECT message_id, fingerprint, status, created_at, updated_at FROM ai_core_command_ledger WHERE message_id = ?",
      messageId,
    );
    return row || null;
  }
}

module.exports = { DurableCommandLedger };
