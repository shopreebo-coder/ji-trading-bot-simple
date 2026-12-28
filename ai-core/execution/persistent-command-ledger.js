"use strict";

const { commandFingerprint } = require("./command-contract");

const VALID_STATUSES = new Set(["CLAIMED", "SUBMITTED", "CONFIRMED", "REJECTED", "UNKNOWN"]);

class PersistentCommandLedger {
  constructor(db) {
    if (!db || typeof db.run !== "function" || typeof db.get !== "function" || typeof db.exec !== "function") {
      throw new Error("database_adapter_required");
    }
    this.db = db;
  }

  async migrate() {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_core_command_ledger (
        message_id TEXT PRIMARY KEY,
        decision_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        status TEXT NOT NULL,
        broker_order_id TEXT,
        result_payload TEXT,
        claimed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_core_command_ledger_status
        ON ai_core_command_ledger(status, updated_at);
    `);
  }

  async claim(command, now = new Date().toISOString()) {
    if (!command || typeof command.messageId !== "string" || !command.messageId) {
      throw new Error("validated_command_required");
    }
    const fingerprint = commandFingerprint(command);
    const insertResult = await this.db.run(
      `INSERT INTO ai_core_command_ledger
        (message_id, decision_id, fingerprint, status, claimed_at, updated_at)
       VALUES (?, ?, ?, 'CLAIMED', ?, ?)
       ON CONFLICT(message_id) DO NOTHING`,
      command.messageId, command.decisionId, fingerprint, now, now
    );
    const row = await this.db.get(
      "SELECT message_id, decision_id, fingerprint, status, broker_order_id, result_payload FROM ai_core_command_ledger WHERE message_id = ?",
      command.messageId
    );
    if (!row) throw new Error("command_claim_persistence_failed");
    if (row.fingerprint !== fingerprint || row.decision_id !== command.decisionId) {
      throw new Error("message_id_reused_with_different_command");
    }
    return {
      claimed: Number(insertResult?.changes || 0) > 0,
      messageId: row.message_id,
      decisionId: row.decision_id,
      fingerprint: row.fingerprint,
      status: row.status,
      brokerOrderId: row.broker_order_id || null,
      result: row.result_payload ? JSON.parse(row.result_payload) : null
    };
  }

  async mark(messageId, status, { brokerOrderId = null, result = null, now = new Date().toISOString() } = {}) {
    const next = String(status || "").toUpperCase();
    if (!VALID_STATUSES.has(next)) throw new Error("invalid_command_status");
    const row = await this.db.get(
      "SELECT status FROM ai_core_command_ledger WHERE message_id = ?",
      messageId
    );
    if (!row) throw new Error("command_not_claimed");
    if (row.status === "CONFIRMED" || row.status === "REJECTED") {
      if (row.status !== next) throw new Error("terminal_command_status");
      return row.status;
    }
    await this.db.run(
      "UPDATE ai_core_command_ledger SET status = ?, broker_order_id = COALESCE(?, broker_order_id), result_payload = COALESCE(?, result_payload), updated_at = ? WHERE message_id = ?",
      next, brokerOrderId, result == null ? null : JSON.stringify(result), now, messageId
    );
    return next;
  }

  async get(messageId) {
    const row = await this.db.get(
      "SELECT message_id, decision_id, fingerprint, status, broker_order_id, result_payload, claimed_at, updated_at FROM ai_core_command_ledger WHERE message_id = ?",
      messageId
    );
    if (!row) return null;
    return {
      messageId: row.message_id,
      decisionId: row.decision_id,
      fingerprint: row.fingerprint,
      status: row.status,
      brokerOrderId: row.broker_order_id || null,
      result: row.result_payload ? JSON.parse(row.result_payload) : null,
      claimedAt: row.claimed_at,
      updatedAt: row.updated_at
    };
  }
}

module.exports = { PersistentCommandLedger, VALID_STATUSES };
