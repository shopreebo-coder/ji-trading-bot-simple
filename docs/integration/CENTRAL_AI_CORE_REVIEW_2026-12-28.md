# FOREX ENGINE PRO — central AI Core integration review

Date: 2026-12-28
Branch: integration/central-ai-core-2026-12-28
Base: main at 795c9eb19559dae4df6b18aed6faee7bcc7296b8

## Scope

Review of the local candidate archive FOREX_ENGINE_PRO_POLICY_AUTOCONFIG_VERIFIED_2026-12-19.zip against the current GitHub main branch. This review does not alter production code or Railway.

## Verified in the candidate archive

- The Live loop calls only centralAICoreRuntime.runCycle(), which delegates decisions to the single AI Core authority.
- Legacy strategy(), manageTrades(), placeTrade(), and closeTrade() entry points fail closed; no legacy decision fallback is present in the active loop.
- Live owns the OANDA broker gateway and credentials. AI Core receives a narrow broker port; it does not construct its own OANDA HTTP client.
- Durable command ledger and close-intent / OANDA transaction reconciliation code are present.
- The model and execution contract is versioned and commands are checked against fresh, version-bound market/account state.
- OANDA Live requires AI_CORE_LIVE_APPROVED=true. No such approval was added or changed during this review.
- PARTIAL_CLOSE is deliberately vetoed by the execution host until durable partial-close recovery is implemented.
- New OPEN commands remain blocked unless an exact, independently verified UTC-midnight NAV baseline exists for the account, day, and environment. No intraday balance is substituted.

## Reproduced local checks

- Command: node --test ai-core/tests/*.test.js ai-core/tests/execution/*.test.js ai-core/tests/integrations/*.test.js ai-core/execution/tests/*.test.js
- Result: 256 passed, 0 failed, 0 skipped.
- JavaScript syntax: node --check passed for 195 JavaScript files.

These are local unit/contract/integration tests. They are not an authenticated OANDA Practice end-to-end test or a Railway PostgreSQL staging test.

## Remaining release blockers

1. Reconcile the candidate with the current main source before transferring files. Do not overwrite main wholesale.
2. Run migrations and recovery tests against a staging PostgreSQL schema matching Railway.
3. Validate account/NAV baseline provenance and instrument metadata against the intended OANDA Practice account.
4. Complete durable partial-close recovery before enabling PARTIAL_CLOSE.
5. Run the full Practice lifecycle: OPEN, modify protection, CLOSE, duplicate delivery, timeout/UNKNOWN, restart recovery, and broker reconciliation.
6. Refresh contradictory/outdated documents. In particular, AI_CORE_DECISION_CONTRACT.md still contains older statements that execution remains disabled, while the December 18/19 runtime code enables the central execution path subject to runtime safety gates.

## Production boundary

No main-branch change, Railway variable change, Railway deployment, database migration, OANDA API request, Practice order, or Live order was performed. The current branch is an isolated integration work branch. Creating this review document is not the integration cutover.

Live trading remains disabled unless the user separately approves it and the required technical gates pass.


## Follow-up verification — 2026-12-28

### AI Core candidate test run

Executed from the local candidate archive with Node.js v22.16.0:

```bash
node --test ai-core/tests/*.test.js ai-core/tests/execution/*.test.js ai-core/tests/integrations/*.test.js ai-core/execution/tests/*.test.js
```

Result: **256 tests passed, 0 failed, 0 skipped**. This is the directly observed result for the listed AI Core and execution test paths. It supersedes neither the broader historical package report nor tests outside those paths.

### Integration boundary discovered

The candidate archive's root `index.js` is not a drop-in replacement for the current `main` file: candidate size is 63,397 bytes, while the current `main` file is 133,834 bytes. The candidate `telemetry/server.js` is also a distinct file (210,641 bytes versus 200,921 bytes on `main`). These differences require a line-by-line functional merge, not wholesale replacement. In particular, production telemetry and existing runtime functions must be preserved.

### Safety / deployment status

- No changes were made to `main`.
- No Railway configuration or deployment was changed.
- No OANDA credentials were accessed and no broker request or order was sent.
- PostgreSQL migration/compatibility remains unverified.
- OANDA Live authentication remains unverified.
- Real trade execution remains disabled pending separate explicit approval and a defined loss limit.

### Next integration work

Merge the candidate AI Core runtime into the current host in small, reviewable file groups; retain the current telemetry/server responsibilities; then run the host-level and PostgreSQL migration tests. Do not promote the branch to production until these checks pass.


### Telemetry suite execution — 2026-12-28

Executed all 42 files under `telemetry/tests` with Node.js v22.16.0. Aggregate result: **117 passed, 35 failed, 10 skipped** (162 tests total). This is not a clean suite.

The observed blockers include missing local `pg` dependency for PostgreSQL-backed test files and smoke-test assumptions requiring a PostgreSQL `DATABASE_URL` plus `USE_PG=true`. With the local SQLite fallback active, PostgreSQL-specific `information_schema` assertions also fail. Ten tests explicitly skipped because no PostgreSQL `DATABASE_URL` was supplied. No database connection or migration against the user's Railway database was attempted.

This test run confirms that the telemetry/PostgreSQL integration stage is still blocked by the local test environment and must be rerun with the correct dependency set and a disposable PostgreSQL test database before it can be marked passed.
