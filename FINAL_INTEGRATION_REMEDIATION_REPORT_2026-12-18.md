# FOREX ENGINE PRO — final local integration remediation
Date: 2026-12-18

## Three requested repairs

1. **Legacy execution paths removed from the active Live source.** `placeTrade`, `closeTrade`, `manageTrades`, and `strategy` are now minimal fail-fast stubs. Their old bodies, including direct OANDA order, close and stop-loss HTTP calls, are no longer present in the active `index.js`. The main loop continues to invoke only `aiCore.runCycle({ allowEntries: closeRecoveryReady })`.
2. **OANDA close reconciliation moved into the Live child.** The Live process starts `TelemetryReconciler` using the existing Live-owned broker gateway. The gateway now exposes `getClosedTrades` and `getTransaction`; the reconciler receives only these methods. It uses the existing telemetry DB/event writer. The API/supervisor process retains no OANDA credentials or network client and no longer registers its dormant reconciler as an active module.
3. **Telemetry reporting corrected.** Parent-process endpoints no longer claim that their own dormant reconciler is polling OANDA. They identify Live-child ownership and explicitly report that parent-process in-memory polling statistics are unavailable. Close completeness remains unknown from the parent rather than fabricating 100%.

## Verification

- Focused AI Core, execution, and integration suite: **253 passed, 0 failed**.
- JavaScript syntax check across all `.js` files excluding `node_modules`: **passed**.
- A broad `node --test` discovery run also included the legacy telemetry test tree: 415 tests, 370 passed, 35 failed, 10 skipped. Several legacy telemetry suites failed in this environment and one old D-Meta source-inspection assertion expected removed legacy strategy code. These failures are not represented as passing; they require a dependency/environment-aware telemetry test run and test maintenance.
- No OANDA HTTP request or broker order was made as part of this work.

## Deployment boundary / remaining external steps

This is a local candidate package. GitHub `main` and Railway production have not been modified. The existing GitHub branch `fix/ai-core-close-recovery-integration` was previously verified identical to `main`; no commit has been published. Railway's latest verified production deployment still points to commit `795c9eb19559dae4df6b18aed6faee7bcc7296b8`.

The package has not been proven against the live Railway PostgreSQL schema or an actual OANDA account. No deployment is claimed. Production deployment requires a repository-matched patch, migration review, deployment approval, health verification, and separate confirmation before any live trading is enabled. `AI_CORE_LIVE_APPROVED` remains a separate explicit gate.

## Important technical note

The broker boundary is module-level within the Live child process: Live constructs and owns the HTTP client and credentials, and passes a narrow broker port to AI Core and the close reconciler. This is not a separate OS process or network-isolated broker service.
