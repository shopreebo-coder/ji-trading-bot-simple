"use strict";

/**
 * Reconciles a close that may have reached OANDA before the process crashed.
 * It never resubmits an order. The caller supplies the broker transaction
 * lookup, a fresh open-trades read, and an idempotent local commit callback.
 */
class OandaCloseReconciler {
  constructor({ db, getTransaction, getOpenTrades, commitClose }) {
    if (!db || typeof db.exec !== "function" || typeof db.run !== "function" || typeof db.get !== "function") {
      throw new TypeError("close_reconciler_database_required");
    }
    for (const [name, fn] of Object.entries({ getTransaction, getOpenTrades, commitClose })) {
      if (typeof fn !== "function") throw new TypeError(`${name}_function_required`);
    }
    this.db = db;
    this.getTransaction = getTransaction;
    this.getOpenTrades = getOpenTrades;
    this.commitClose = commitClose;
    this.ready = false;
  }

  async migrate() {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_core_broker_reconciliation (
        transaction_id TEXT PRIMARY KEY,
        trade_id TEXT NOT NULL,
        close_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_core_broker_reconciliation_status
        ON ai_core_broker_reconciliation(status)
    `);
    this.ready = true;
  }

  async recoverPendingCloses({ limit = 100 } = {}) {
    if (!this.ready) throw new Error("close_reconciler_not_migrated");
    const safeLimit = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 100)));
    const rows = await this.db.all(
      "SELECT transaction_id, payload_json FROM ai_core_broker_reconciliation WHERE status = 'COMMITTING' ORDER BY created_at ASC LIMIT ?",
      safeLimit,
    );
    const results = [];
    for (const row of rows) {
      let payload;
      try { payload = JSON.parse(row.payload_json); }
      catch (_) {
        results.push({ status: "INVALID_RECORD", transactionId: row.transaction_id, reason: "reconciliation_payload_invalid" });
        continue;
      }
      try {
        results.push(await this.reconcileClose({
          transactionId: row.transaction_id,
          tradeId: payload.tradeId,
          closeKind: payload.closeKind,
          expectedClosedUnits: payload.expectedClosedUnits ?? null,
        }));
      } catch (error) {
        results.push({ status: "RECOVERY_ERROR", transactionId: row.transaction_id, reason: String(error?.message || error) });
      }
    }
    return { scanned: rows.length, results };
  }

  async reconcileClose({ transactionId, tradeId, closeKind = "FULL", expectedClosedUnits = null }) {
    if (!this.ready) throw new Error("close_reconciler_not_migrated");
    if (!nonEmpty(transactionId) || !nonEmpty(tradeId)) throw new Error("close_reconciliation_identity_required");
    const kind = String(closeKind).toUpperCase();
    if (kind !== "FULL" && kind !== "PARTIAL") throw new Error("invalid_close_reconciliation_kind");

    const existing = await this.db.get(
      "SELECT status, trade_id, close_kind FROM ai_core_broker_reconciliation WHERE transaction_id = ?",
      transactionId,
    );
    if (existing?.status === "COMMITTED") return { status: "ALREADY_RECONCILED", transactionId };
    if (existing && (existing.trade_id !== tradeId || existing.close_kind !== kind)) {
      throw new Error("broker_transaction_reconciliation_identity_conflict");
    }

    const transaction = await this.getTransaction(transactionId);
    const evidence = classifyCloseTransaction(transaction, tradeId, kind, expectedClosedUnits);
    if (!evidence.confirmed) return { status: "UNCONFIRMED", reason: evidence.reason, transactionId };

    const openTrades = await this.getOpenTrades();
    if (!Array.isArray(openTrades)) throw new Error("oanda_open_trades_unavailable_during_reconciliation");
    const stillOpen = openTrades.some(t => String(t?.id) === String(tradeId));
    if (kind === "FULL" && stillOpen) return { status: "INCONSISTENT", reason: "trade_still_open_after_full_close_transaction", transactionId };
    if (kind === "PARTIAL" && !stillOpen) return { status: "INCONSISTENT", reason: "trade_missing_after_partial_close_transaction", transactionId };

    const now = new Date().toISOString();
    const payload = JSON.stringify({ transactionId, tradeId, closeKind: kind, expectedClosedUnits, evidence, reconciledAt: now });
    await this.db.run(
      `INSERT INTO ai_core_broker_reconciliation (transaction_id, trade_id, close_kind, status, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, 'COMMITTING', ?, ?, ?)
       ON CONFLICT(transaction_id) DO UPDATE SET status='COMMITTING', payload_json=excluded.payload_json, updated_at=excluded.updated_at RETURNING transaction_id`,
      transactionId, tradeId, kind, payload, now, now,
    );

    // commitClose MUST be idempotent on transactionId. If the process dies
    // after the callback but before COMMITTED is stored, the callback can run again.
    await this.commitClose({ transactionId, tradeId, closeKind: kind, transaction, evidence, openTrades });
    await this.db.run(
      "UPDATE ai_core_broker_reconciliation SET status='COMMITTED', updated_at=? WHERE transaction_id=?",
      new Date().toISOString(), transactionId,
    );
    return { status: "RECONCILED", transactionId, tradeId, closeKind: kind };
  }
}

function classifyCloseTransaction(transaction, tradeId, kind, expectedClosedUnits) {
  if (!transaction || typeof transaction !== "object") return { confirmed: false, reason: "broker_transaction_missing" };
  if (transaction.type !== "ORDER_FILL") return { confirmed: false, reason: "broker_transaction_not_order_fill" };
  const closed = Array.isArray(transaction.tradesClosed) ? transaction.tradesClosed : [];
  const reduced = transaction.tradeReduced && typeof transaction.tradeReduced === "object" ? transaction.tradeReduced : null;
  const closedMatch = closed.find(item => String(item?.tradeID) === String(tradeId));
  const reducedMatch = reduced && String(reduced.tradeID) === String(tradeId) ? reduced : null;
  if (kind === "FULL") {
    if (!closedMatch) return { confirmed: false, reason: "full_close_trade_not_in_trades_closed" };
    return { confirmed: true, evidenceType: "tradesClosed", brokerUnits: closedMatch.units ?? null };
  }
  if (!reducedMatch) return { confirmed: false, reason: "partial_close_trade_reduction_missing" };
  if (expectedClosedUnits != null) {
    const actual = Math.abs(Number(reducedMatch.units));
    const expected = Math.abs(Number(expectedClosedUnits));
    if (!Number.isFinite(actual) || !Number.isFinite(expected) || Math.abs(actual - expected) > 1e-8) {
      return { confirmed: false, reason: "partial_close_units_mismatch" };
    }
  }
  return { confirmed: true, evidenceType: "tradeReduced", brokerUnits: reducedMatch.units ?? null };
}

function nonEmpty(value) { return typeof value === "string" && value.trim().length > 0; }

module.exports = { OandaCloseReconciler, classifyCloseTransaction };
