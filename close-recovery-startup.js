"use strict";

/**
 * One-shot, fail-closed startup gate for close reconciliation.
 * This component is intentionally dependency-injected and is not mounted by
 * index.js. When enabled, trading readiness is granted only after every
 * discovered pending close has been reconciled or was already committed.
 * It never submits broker orders.
 */
function createCloseRecoveryStartup({ reconciler, getCloseRecoverySnapshot = null, closeIntentRecovery = null, enabled = false, logger = null }) {
  if (!reconciler || typeof reconciler.migrate !== "function" || typeof reconciler.recoverPendingCloses !== "function") {
    throw new TypeError("close_recovery_reconciler_required");
  }
  if (getCloseRecoverySnapshot !== null && typeof getCloseRecoverySnapshot !== "function") throw new TypeError("close_recovery_snapshot_must_be_function");
  if (closeIntentRecovery !== null && typeof closeIntentRecovery.recoverPending !== "function") throw new TypeError("close_intent_recovery_invalid");
  if (logger !== null && typeof logger !== "function") throw new TypeError("close_recovery_logger_must_be_function");

  let runPromise = null;
  let state = { status: "NOT_RUN", ready: false, result: null };

  async function run({ limit = 100 } = {}) {
    if (runPromise) return runPromise;
    runPromise = (async () => {
      if (enabled !== true) {
        state = { status: "DISABLED", ready: false, result: null };
        return state;
      }
      try {
        await reconciler.migrate();
        let intentRecovery = null;
        if (closeIntentRecovery && getCloseRecoverySnapshot) {
          const before = await getCloseRecoverySnapshot({ limit });
          if (!before || !Array.isArray(before.intents) || before.truncated === true) throw new Error("close_intent_recovery_snapshot_incomplete");
          intentRecovery = await closeIntentRecovery.recoverPending(before.intents);
        }
        const result = await reconciler.recoverPendingCloses({ limit });
        const outcomes = Array.isArray(result?.results) ? result.results : null;
        if (!outcomes || !Number.isFinite(Number(result?.scanned))) throw new Error("close_recovery_result_invalid");
        const safe = outcomes.every(item => item && ["RECONCILED", "ALREADY_RECONCILED"].includes(item.status));
        const recoverySnapshot = getCloseRecoverySnapshot ? await getCloseRecoverySnapshot({ limit }) : null;
        const unresolvedIntents = Number(recoverySnapshot?.unresolvedTotal || 0);
        const committingReconciliations = Number(recoverySnapshot?.committingReconciliations || 0);
        const snapshotValid = !getCloseRecoverySnapshot || (
          recoverySnapshot && Array.isArray(recoverySnapshot.intents) &&
          Number.isFinite(unresolvedIntents) && Number.isFinite(committingReconciliations) &&
          recoverySnapshot.truncated !== true && recoverySnapshot.intents.length === unresolvedIntents
        );
        // SUBMITTING/UNKNOWN/CONFIRMED intents need exact broker reconciliation.
        // This gate deliberately blocks rather than guessing or resubmitting.
        const intentRecoverySafe = !closeIntentRecovery || (intentRecovery && intentRecovery.ready === true);
        const ready = safe && intentRecoverySafe && outcomes.length === Number(result.scanned) && snapshotValid &&
          unresolvedIntents === 0 && committingReconciliations === 0;
        state = { status: ready ? "READY" : "BLOCKED", ready, result, intentRecovery, recoverySnapshot };
        if (logger) logger({ event: "close_recovery_startup", status: state.status, scanned: result.scanned, unresolved: outcomes.filter(item => !["RECONCILED", "ALREADY_RECONCILED"].includes(item?.status)).length, unresolvedIntents, committingReconciliations });
        return state;
      } catch (error) {
        state = { status: "ERROR", ready: false, result: null, error: String(error?.message || error) };
        if (logger) logger({ event: "close_recovery_startup", status: "ERROR", error: state.error });
        return state;
      }
    })();
    return runPromise;
  }

  function assertReady() {
    if (state.ready !== true) throw new Error(`close_recovery_startup_not_ready:${state.status}`);
    return true;
  }

  return { run, assertReady, getState: () => ({ ...state }) };
}

module.exports = { createCloseRecoveryStartup };
