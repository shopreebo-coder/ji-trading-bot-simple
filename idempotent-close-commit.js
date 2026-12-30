"use strict";

/**
 * Makes durable close bookkeeping exactly-once per OANDA transaction ID.
 * `apply(tx, evidence)` must perform only durable DB writes through the supplied
 * transaction adapter. Never put network calls or in-memory cleanup in `apply`.
 */
async function migrateCloseCommitReceipts(db) {
  if (!db || typeof db.exec !== "function") throw new TypeError("close_commit_database_required");
  await db.exec(`
    CREATE TABLE IF NOT EXISTS ai_core_close_commit_receipts (
      transaction_id TEXT PRIMARY KEY,
      trade_id TEXT NOT NULL,
      close_kind TEXT NOT NULL,
      committed_at TEXT NOT NULL
    )
  `);
}

function createIdempotentCloseCommit({ db, apply, clock = () => new Date().toISOString() }) {
  if (!db || typeof db.transaction !== "function") throw new TypeError("transactional_database_required");
  if (typeof apply !== "function") throw new TypeError("close_commit_apply_required");
  return async function commitClose(evidence) {
    const { transactionId, tradeId, closeKind } = evidence || {};
    if (![transactionId, tradeId, closeKind].every(v => typeof v === "string" && v.trim())) {
      throw new Error("close_commit_identity_required");
    }
    return db.transaction(async tx => {
      const inserted = await tx.run(
        `INSERT INTO ai_core_close_commit_receipts (transaction_id, trade_id, close_kind, committed_at)
         VALUES (?, ?, ?, ?) ON CONFLICT(transaction_id) DO NOTHING RETURNING transaction_id`,
        transactionId, tradeId, closeKind, clock(),
      );
      if (Number(inserted?.changes || 0) === 0) {
        const existing = await tx.get(
          "SELECT trade_id, close_kind FROM ai_core_close_commit_receipts WHERE transaction_id = ?",
          transactionId,
        );
        if (!existing || existing.trade_id !== tradeId || existing.close_kind !== closeKind) {
          throw new Error("close_commit_transaction_identity_conflict");
        }
        return { committed: false, duplicate: true, transactionId };
      }
      const applied = await apply(tx, evidence);
      return { committed: true, duplicate: false, transactionId, applied: applied ?? null };
    });
  };
}

module.exports = { migrateCloseCommitReceipts, createIdempotentCloseCommit };
