"use strict";

/**
 * Resolve a close intent left SUBMITTING/UNKNOWN after a process crash.
 * Uses the transaction cursor captured before the close request and OANDA's
 * sinceid endpoint. Ambiguous or oversized histories fail closed.
 */
function createOandaCloseIntentRecovery({ getTransactionsSinceId, markConfirmed, markResolved = async () => {}, reconcileClose, maxTransactions = 1000 }) {
  for (const [name, fn] of Object.entries({ getTransactionsSinceId, markConfirmed, markResolved, reconcileClose })) {
    if (typeof fn !== "function") throw new TypeError(`${name}_function_required`);
  }
  const limit = Math.max(1, Math.min(10_000, Math.trunc(Number(maxTransactions) || 1000)));

  async function recoverIntent(intent) {
    if (!intent || !nonEmpty(intent.intent_id) || !nonEmpty(intent.trade_id)) return { status: "INVALID_INTENT" };
    let transactionId = String(intent.broker_transaction_id || "");
    let transaction = null;
    if (String(intent.status).toUpperCase() === "CONFIRMED" && /^\d+$/.test(transactionId)) {
      // A previously persisted broker ID is stronger evidence than a history search.
    } else {
      const cursor = String(intent.transaction_cursor || "");
      if (!/^\d+$/.test(cursor)) return { status: "BLOCKED", reason: "transaction_cursor_missing_or_invalid", intentId: intent.intent_id };
      const history = await getTransactionsSinceId(cursor);
      if (!history || !Array.isArray(history.transactions) || !/^\d+$/.test(String(history.lastTransactionID || ""))) {
        return { status: "BLOCKED", reason: "transaction_history_invalid", intentId: intent.intent_id };
      }
      if (history.transactions.length > limit) return { status: "BLOCKED", reason: "transaction_history_exceeds_limit", intentId: intent.intent_id };
      const candidates = history.transactions.filter(tx => isMatchingCloseFill(tx, intent.trade_id));
      if (candidates.length === 0) return { status: "NOT_FOUND", intentId: intent.intent_id, cursor, latestTransactionId: String(history.lastTransactionID) };
      if (candidates.length !== 1) return { status: "AMBIGUOUS", intentId: intent.intent_id, candidateCount: candidates.length };
      transaction = candidates[0];
      transactionId = String(transaction.id || "");
      if (!/^\d+$/.test(transactionId) || compareNumericIds(transactionId, cursor) <= 0) {
        return { status: "BLOCKED", reason: "matching_transaction_id_invalid", intentId: intent.intent_id };
      }
      // Persist the exact broker ID before attempting local reconciliation.
      await markConfirmed({ intentId: intent.intent_id, transactionId });
    }
    const reconciled = await reconcileClose({
      transactionId,
      tradeId: String(intent.trade_id),
      closeKind: "FULL",
      transaction,
      recoveredIntent: true,
    });
    if (!reconciled || !["RECONCILED", "ALREADY_RECONCILED"].includes(reconciled.status)) {
      return { status: "BLOCKED", reason: reconciled?.reason || reconciled?.status || "reconciliation_not_confirmed", intentId: intent.intent_id, transactionId };
    }
    await markResolved({ intentId: intent.intent_id, transactionId });
    return { status: "RECONCILED", intentId: intent.intent_id, transactionId };
  }

  async function recoverPending(intents) {
    if (!Array.isArray(intents)) throw new TypeError("close_intents_array_required");
    const results = [];
    for (const intent of intents) {
      try { results.push(await recoverIntent(intent)); }
      catch (error) { results.push({ status: "ERROR", intentId: intent?.intent_id || null, reason: String(error?.message || error) }); }
    }
    return { scanned: intents.length, results, ready: results.every(item => item.status === "RECONCILED") };
  }

  return { recoverIntent, recoverPending };
}

function isMatchingCloseFill(transaction, tradeId) {
  if (!transaction || transaction.type !== "ORDER_FILL") return false;
  const closed = Array.isArray(transaction.tradesClosed) && transaction.tradesClosed.some(item => String(item?.tradeID) === String(tradeId));
  // closeTrade() uses OANDA full-trade close endpoint. A tradeReduced event
  // is a partial reduction, not proof that this full-close intent completed.
  return Boolean(closed);
}
function compareNumericIds(a, b) {
  const aa = BigInt(String(a)); const bb = BigInt(String(b));
  return aa < bb ? -1 : aa > bb ? 1 : 0;
}
function nonEmpty(value) { return typeof value === "string" && value.trim().length > 0; }

module.exports = { createOandaCloseIntentRecovery, isMatchingCloseFill };
