"use strict";

const crypto = require("node:crypto");
const {
  migrateCloseRecovery,
  beginCloseIntent,
  markCloseIntentResult,
  commitTradeClose,
  listPendingCloseIntents,
} = require("./close-recovery");

/**
 * Orchestrates a single close without making assumptions about broker APIs.
 * All broker operations are injected by the caller, so tests can use mocks.
 * This function never retries an ambiguous broker request.
 */
function createCloseRecoveryRuntime({
  db,
  getTransactionCursor,
  submitClose,
  verifyCloseFill,
  buildCloseEvent,
  onCommitted,
  onUnresolved,
}) {
  for (const [name, fn] of Object.entries({
    getTransactionCursor, submitClose, verifyCloseFill, buildCloseEvent,
  })) {
    if (typeof fn !== "function") throw new Error(`close_runtime_missing_${name}`);
  }

  let initialized = false;

  async function initialize() {
    await migrateCloseRecovery(db);
    initialized = true;
    const pending = await listPendingCloseIntents(db);
    return { ready: pending.length === 0, pendingCount: pending.length };
  }

  async function close({ tradeId, reason, metadata = {} }) {
    if (!initialized) throw new Error("close_runtime_not_initialized");
    const id = String(tradeId || "").trim();
    if (!id) throw new Error("close_runtime_missing_trade_id");

    // A pending close blocks duplicate requests for that same trade only.
    // Entry creation is gated separately; protective management of other trades continues.
    const pending = await listPendingCloseIntents(db);
    if (pending.some(item => String(item.trade_id) === id)) {
      return { ok: false, status: "BLOCKED", reason: "TRADE_CLOSE_UNRESOLVED", pendingCount: pending.length };
    }

    // Cursor acquisition is read-only. If it fails, no close request is sent.
    let cursor;
    try {
      cursor = await getTransactionCursor();
      if (cursor === undefined || cursor === null || String(cursor).trim() === "") {
        throw new Error("empty_transaction_cursor");
      }
    } catch (error) {
      return { ok: false, status: "BLOCKED", reason: "PRE_CLOSE_CURSOR_UNAVAILABLE", error: error.message };
    }

    const intentId = crypto.randomUUID();
    try {
      await beginCloseIntent(db, {
        intentId,
        tradeId: id,
        transactionCursor: String(cursor),
        metadata,
      });
    } catch (error) {
      return { ok: false, status: "BLOCKED", reason: "CLOSE_INTENT_NOT_PERSISTED", error: error.message };
    }

    let brokerResult;
    try {
      brokerResult = await submitClose(id);
    } catch (error) {
      await markCloseIntentResult(db, {
        intentId,
        status: "UNKNOWN",
        error: error?.message || "broker_close_outcome_unknown",
      });
      if (onUnresolved) await onUnresolved({ intentId, tradeId: id, reason: "SUBMIT_OUTCOME_UNKNOWN" });
      return { ok: false, status: "UNKNOWN", intentId };
    }

    let confirmation;
    try {
      confirmation = await verifyCloseFill({
        tradeId: id,
        transactionCursor: String(cursor),
        brokerResult,
      });
      if (!confirmation || confirmation.confirmed !== true || !confirmation.transactionId) {
        throw new Error("exact_broker_close_fill_not_confirmed");
      }
    } catch (error) {
      await markCloseIntentResult(db, {
        intentId,
        status: "UNKNOWN",
        error: error?.message || "broker_confirmation_unknown",
      });
      if (onUnresolved) await onUnresolved({ intentId, tradeId: id, reason: "FILL_NOT_VERIFIED" });
      return { ok: false, status: "UNKNOWN", intentId };
    }

    await markCloseIntentResult(db, {
      intentId,
      status: "CONFIRMED",
      transactionId: String(confirmation.transactionId),
    });

    const event = await buildCloseEvent({
      tradeId: id,
      reason: reason || "UNSPECIFIED",
      metadata,
      confirmation,
    });
    const committed = await commitTradeClose(db, {
      intentId,
      tradeId: id,
      transactionId: String(confirmation.transactionId),
      event,
    });
    if (onCommitted && !committed.duplicate) {
      await onCommitted({ tradeId: id, intentId, confirmation, committed, metadata, event });
    }
    return { ok: true, status: "COMMITTED", intentId, confirmation, committed };
  }

  return { initialize, close };
}

module.exports = { createCloseRecoveryRuntime };
