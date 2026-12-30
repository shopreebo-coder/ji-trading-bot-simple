# FOREX ENGINE PRO — AI CORE integration work status

Date: 2026-12-09
Scope: isolated working copy only. No GitHub push, Railway mutation, database migration, credential read, OANDA API request, or broker order was made.

## Work completed in this working copy

1. Added the AI CORE v1.6 source tree under `ai-core/` from the separately supplied AI CORE integration package.
2. Hardened the legacy OANDA data readers in `index.js` so broker read failures no longer manufacture permissive values:
   - open-trades read failure now throws instead of returning `[]`;
   - malformed/missing pricing data and invalid spreads now throw instead of returning `0`;
   - balance/account-summary failures now throw instead of returning balance `100` and margin `0`;
   - position sizing rejects invalid inputs and no longer forces a minimum one-unit trade from invalid calculations;
   - trade management pauses when the open-position snapshot is unavailable instead of treating the account as flat.
3. Preserved the existing broker-side SL/TP order payload. No legacy entry, exit, sizing formula, or stop-management strategy was intentionally replaced in this patch.

## Integration blockers — not safe to enable Live execution yet

1. The supplied Live repository does not contain AI CORE. The AI CORE files came from the separate integration archive and are now present only in this working copy.
2. The current `index.js` still contains and invokes the independent legacy `strategy()` and `manageTrades()` loops. AI CORE is not the sole authority.
3. The AI CORE host adapter is opt-in and reports `observe_recommend_only`; the separate live execution host requires explicit enablement and a complete set of trusted providers.
4. The AI CORE decision contract explicitly keeps commands non-executable until account-level risk, broker metadata, and end-to-end Practice validation are complete.
5. A durable, account-bound provider for daily loss, drawdown, gross exposure, and proposed-trade risk is not implemented and validated against actual OANDA snapshots. Missing values correctly veto OPEN.
6. The supplied Live archive is not the currently deployed source revision: its SHA-256 matched the previous upload, not a fresh Railway checkout. The deployment source must be reconciled before any production cutover.
7. The archive's legacy telemetry includes Shadow-related modules/migrations, which are not to be reactivated as a parallel strategy or learning system. Migration scope must be reduced to the new AI CORE learning store and verified before database changes.

## Safety decision

This package is **not Live-ready**. Do not set an execution flag, switch OANDA to Live, run migrations, or deploy this copy. The fail-closed reader changes are defensive hardening, not proof of correct FX risk sizing. The legacy fixed pip-value approximation remains unsuitable as the final risk calculator; AI CORE's account-currency FX calculator and independently calculated proposed risk must be wired to fresh broker conversion quotes and verified metadata first.

## Required next engineering steps

1. Reconcile this source against the exact current Railway deployment commit.
2. Implement a single composition root: AI CORE evaluates verified market/account/position snapshots; only its strict command contract reaches the dispatcher; no fallback to legacy `strategy()`.
3. Move position lifecycle authority (HOLD/CLOSE/PARTIAL_CLOSE/MOVE_SL/MOVE_TP) to AI CORE commands, while broker-side SL/TP and independent safety vetoes remain enforced.
4. Implement and persist verified account risk baselines and same-snapshot risk metrics; fail closed on any missing/stale/mismatched fact.
5. Add command idempotency/reconciliation for OPEN and close operations, including ambiguous broker timeouts.
6. Build tests against mocked OANDA responses, then validate the entire command lifecycle against an explicitly selected OANDA Practice account before considering any Live approval.
7. Verify learning writes only confirmed Live trade outcomes, survives restart, and obeys the 3 GB storage cap. Do not import old database history.

## Validation performed in this turn

- `node --check index.js`: passed.
- `find . -type f -name '*.js' -print0 | xargs -0 -n1 node --check`: passed for every JavaScript file in the working copy.
- AI CORE suite: 192 tests passed, 0 failed (`node --test tests/*.test.js tests/execution/*.test.js tests/integrations/*.test.js tests/execution/tests/*.test.js`).
- No claim is made that the system is fully integrated or safe for real orders.

## Follow-up work — AI CORE decision authority boundary

Added `ai-core/integrations/decision-authority.js` as the single decision-to-command path. It obtains a market snapshot and version-bound account/position snapshot, asks AI CORE to decide, converts only the AI CORE decision intent into the strict command contract, and submits that command to the independent dispatcher. It contains no legacy strategy fallback. Missing or invalid snapshots block the cycle. The dispatcher remains responsible for idempotency, freshness checks, broker result reconciliation, and independent safety vetoes.

Added tests for AI CORE-owned HOLD dispatch and fail-closed behavior when account state is unavailable. Full AI CORE test suite now passes 194/194; all JavaScript files pass `node --check`.

**Important integration boundary:** this new authority component is implemented and tested in the isolated working copy, but it is not yet mounted into `index.js` or the Railway process. The existing `runBot()` still invokes legacy `strategy()` and `manageTrades()`. Therefore the production system has NOT yet switched to AI CORE as its sole authority. Do not enable broker execution or deploy until the main-process composition root, trusted OANDA snapshot/risk providers, lifecycle management, and end-to-end Practice checks are complete. The capital baseline can be configured tomorrow, but its absence cannot be bypassed for OPEN commands.

## 2026-12-09 — close confirmation and transactional adapter remediation

Implemented in the isolated working copy:
- Added `db.transaction(work)` to the PostgreSQL adapter using a dedicated pooled client with BEGIN/COMMIT/ROLLBACK and transaction-scoped query helpers.
- Added `db.transaction(work)` to the SQLite adapter using BEGIN IMMEDIATE/COMMIT/ROLLBACK.
- Added SQLite commit/rollback tests (`telemetry/tests/dbAdapterTransaction.test.js`).
- Hardened OANDA close confirmation: `requireTradeCloseFill(data, expectedTradeId)` now requires an `orderFillTransaction.id` and an exact matching `tradesClosed[].tradeID`.
- Updated `index.js` close branches to preserve in-memory trade state and defer close telemetry/cleanup until OANDA confirms the exact trade close. Broker transaction ID, fill price, realized P/L and broker time are attached to the close event.
- Moved close-related counters and time-exit telemetry behind broker confirmation.

Verification:
- All JavaScript files pass `node --check`.
- 241 of 244 tests pass in the expanded suite.
- Three `live-close-integration` tests remain failing because the durable close-intent/receipt/recovery runtime is not yet wired into the Live host and telemetry exports.

Important remaining boundary:
- The durable close-intent schema migration is not enabled or run against Railway. Production DB schema changes require separate explicit authorization.
- No GitHub push, Railway deployment, OANDA request, or broker order was performed.
- AI CORE still does not replace the legacy entry/position strategy loop; this work only hardens the close confirmation stage.
