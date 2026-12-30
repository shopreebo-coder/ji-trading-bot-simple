"use strict";
const { OandaCloseReconciler } = require("./oanda-close-reconciler");
const { createOandaCloseIntentRecovery } = require("./oanda-close-intent-recovery");
const { createCloseRecoveryStartup } = require("./close-recovery-startup");
const { migrateTelemetryCloseCommit } = require("./telemetry-close-commit");

/**
 * Composes the read-only OANDA history resolver with idempotent local recovery.
 * The caller owns credentials and decides when to invoke startup.run().
 */
function createOandaCloseRecoveryRuntime({ db, oanda, commitTradeClose, getCloseRecoverySnapshot, markCloseIntentConfirmed, markCloseIntentResolved = async () => {}, enabled = false, logger = null }) {
  if (!db || typeof db.exec !== "function") throw new TypeError("close_recovery_db_required");
  if (!oanda || typeof oanda.getTransaction !== "function" || typeof oanda.getTransactionsSinceId !== "function" || typeof oanda.getOpenTrades !== "function") {
    throw new TypeError("close_recovery_oanda_read_client_required");
  }
  if (typeof commitTradeClose !== "function" || typeof getCloseRecoverySnapshot !== "function" || typeof markCloseIntentConfirmed !== "function") {
    throw new TypeError("close_recovery_persistence_callbacks_required");
  }

  const reconciler = new OandaCloseReconciler({
    db,
    getTransaction: id => oanda.getTransaction(id),
    getOpenTrades: () => oanda.getOpenTrades(),
    commitClose: async ({ transactionId, tradeId, closeKind, transaction }) => {
      const pnl = Number(transaction?.pl);
      const event = {
        type: "trade_close",
        symbol: transaction?.instrument || null,
        tradeId: String(tradeId),
        transactionId: String(transactionId),
        recoveredFromBrokerHistory: true,
        brokerTransactionTime: transaction?.time || null,
        brokerPrice: transaction?.price == null ? null : String(transaction.price),
        brokerUnits: transaction?.units == null ? null : String(transaction.units),
        realizedPnl: Number.isFinite(pnl) ? pnl : null,
        closeKind,
      };
      await commitTradeClose({ transactionId, tradeId, closeKind, event });
    },
  });

  const intentRecovery = createOandaCloseIntentRecovery({
    getTransactionsSinceId: id => oanda.getTransactionsSinceId(id),
    markConfirmed: markCloseIntentConfirmed,
    markResolved: markCloseIntentResolved,
    reconcileClose: args => reconciler.reconcileClose(args),
  });

  const startup = createCloseRecoveryStartup({
    reconciler,
    closeIntentRecovery: intentRecovery,
    getCloseRecoverySnapshot,
    enabled,
    logger,
  });

  return {
    async run(options) {
      await migrateTelemetryCloseCommit(db);
      return startup.run(options);
    },
    assertReady: () => startup.assertReady(),
    getState: () => startup.getState(),
    reconciler,
    intentRecovery,
  };
}

module.exports = { createOandaCloseRecoveryRuntime };
