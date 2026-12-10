"use strict";

const {
  listPendingCloseIntents,
  markCloseIntentResult,
  commitTradeClose,
} = require("./close-recovery");

/**
 * Reconcile persisted close intents using OANDA's read-only transactions/sinceid
 * endpoint. This function never sends or retries a broker order.
 *
 * A close is committed only when exactly one ORDER_FILL transaction after the
 * stored cursor explicitly lists the exact tradeID in tradesClosed.
 */
async function recoverPendingCloseIntents({
  db,
  fetchTransactionsSince,
  buildRecoveredEvent,
  onCommitted,
  onUnresolved,
}) {
  if (typeof fetchTransactionsSince !== "function") {
    throw new Error("close_recovery_missing_fetch_transactions_since");
  }
  if (typeof buildRecoveredEvent !== "function") {
    throw new Error("close_recovery_missing_build_recovered_event");
  }

  const pending = await listPendingCloseIntents(db);
  const results = [];

  for (const intent of pending) {
    const tradeId = String(intent.trade_id);
    let response;
    try {
      response = await fetchTransactionsSince(String(intent.transaction_cursor));
    } catch (error) {
      const item = {
        intentId: intent.intent_id,
        tradeId,
        status: "UNRESOLVED",
        reason: "TRANSACTION_LOOKUP_FAILED",
        error: error?.message || String(error),
      };
      results.push(item);
      if (onUnresolved) await onUnresolved(item);
      continue;
    }

    const transactions = response?.transactions;
    if (!Array.isArray(transactions) || response.lastTransactionID == null) {
      const item = {
        intentId: intent.intent_id,
        tradeId,
        status: "UNRESOLVED",
        reason: "INVALID_TRANSACTION_RESPONSE",
      };
      results.push(item);
      if (onUnresolved) await onUnresolved(item);
      continue;
    }

    const matches = transactions.filter(tx =>
      tx?.type === "ORDER_FILL" &&
      Array.isArray(tx.tradesClosed) &&
      tx.tradesClosed.some(closed => String(closed?.tradeID ?? "") === tradeId) &&
      tx.id != null
    );

    if (matches.length !== 1) {
      const item = {
        intentId: intent.intent_id,
        tradeId,
        status: "UNRESOLVED",
        reason: matches.length === 0 ? "NO_EXACT_CLOSE_FILL_FOUND" : "MULTIPLE_EXACT_CLOSE_FILLS_FOUND",
        matchCount: matches.length,
        lastTransactionID: String(response.lastTransactionID),
      };
      results.push(item);
      if (onUnresolved) await onUnresolved(item);
      continue;
    }

    const fill = matches[0];
    try {
      if (intent.status !== "CONFIRMED") {
        await markCloseIntentResult(db, {
          intentId: intent.intent_id,
          status: "CONFIRMED",
          transactionId: String(fill.id),
        });
      } else if (String(intent.broker_transaction_id) !== String(fill.id)) {
        throw new Error("persisted_confirmation_differs_from_broker_history");
      }

      const event = await buildRecoveredEvent({
        intent,
        tradeId,
        transaction: fill,
        metadata: (() => {
          try { return intent.metadata_json ? JSON.parse(intent.metadata_json) : {}; }
          catch (_) { throw new Error("persisted_close_metadata_invalid"); }
        })(),
      });
      const committed = await commitTradeClose(db, {
        intentId: intent.intent_id,
        tradeId,
        transactionId: String(fill.id),
        event,
      });
      if (!committed.duplicate && onCommitted) {
        await onCommitted({
          intentId: intent.intent_id,
          tradeId,
          transactionId: String(fill.id),
          metadata: (() => {
            try { return intent.metadata_json ? JSON.parse(intent.metadata_json) : {}; }
            catch (_) { throw new Error("persisted_close_metadata_invalid"); }
          })(),
          committed,
        });
      }
      results.push({
        intentId: intent.intent_id,
        tradeId,
        status: "COMMITTED",
        transactionId: String(fill.id),
        duplicate: !!committed.duplicate,
      });
    } catch (error) {
      const item = {
        intentId: intent.intent_id,
        tradeId,
        status: "UNRESOLVED",
        reason: "RECOVERY_COMMIT_FAILED",
        error: error?.message || String(error),
      };
      results.push(item);
      if (onUnresolved) await onUnresolved(item);
    }
  }

  const stillPending = await listPendingCloseIntents(db);
  return {
    ok: stillPending.length === 0,
    recovered: results.filter(item => item.status === "COMMITTED").length,
    unresolved: stillPending.length,
    results,
  };
}

module.exports = { recoverPendingCloseIntents };
