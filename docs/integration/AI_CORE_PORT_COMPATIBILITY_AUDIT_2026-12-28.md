# AI Core port compatibility audit — 2026-12-28

## Scope
Compared the recovered `FOREX_ENGINE_PRO_POLICY_AUTOCONFIG_VERIFIED_2026-12-19.zip` package with branch `fix/ai-core-entry-lock-2026-12-28`. No production files, Railway services, OANDA accounts, or live positions were changed.

## Verified archive results
- Full archive restored locally, including its root host files and sibling `live/` adapters.
- `ai-core/package.json` identifies version 1.6.0 and requires Node >=20.
- `npm test` in the complete archived project: 158 tests passed, 0 failed.
- The earlier partial extraction omitted host-level files and produced false ENOENT test failures; the full archive test is the valid result.
- Tests use local SQLite fixtures. They do not establish Railway PostgreSQL compatibility or live OANDA readiness.

## Current branch compatibility findings
- Current branch has no `ai-core/` directory and no `live/` directory.
- Current `index.js` is materially newer/larger than the archived host entrypoint. Do not replace it with the archive's older root `index.js`.
- Current `index.js` still owns OANDA HTTP requests directly through Axios. The archived central runtime expects a broker port with methods including price/candle/account/open-trade reads, instrument metadata, execution, and close-recovery transaction reads.
- Current `telemetry/db-adapter.js` exposes async `exec/all/get/run`, which is broadly compatible with the AI Core store's database interface.
- Current `telemetry/index.js` exports `logEvent` and `db`, but does not export the durable close lifecycle functions required by the archived runtime: `beginCloseIntent`, `markCloseIntentResult`, `commitTradeClose`, and `ensureCloseLifecycle`.
- The archived runtime requires those lifecycle functions so broker close submissions can be reconciled and committed exactly once. They must not be stubbed or replaced with fire-and-forget telemetry.
- The archive's README contains both an earlier read-only integration description and a later mandatory central Live authority description. The executable runtime and tests must take precedence over the conflicting prose; documentation should be reconciled during porting.

## Required port sequence
1. Port the AI Core source tree and its sibling OANDA adapters without replacing current root `index.js`.
2. Port and adapt durable close-intent, broker-reconciliation, and confirmed-close telemetry lifecycle functions to the current database adapter. Add migrations and restart/replay tests.
3. Build one shared OANDA broker gateway and adapt current Axios call sites to it; do not create a second independent broker connection or parallel execution path.
4. Adapt current `index.js` startup to initialize close recovery, then the central AI Core runtime, then run only `aiCore.runCycle()`. Legacy `strategy`, `placeTrade`, `closeTrade`, and `manageTrades` must remain disabled.
5. Add compatibility tests against the current telemetry schema and the current host's actual startup contract. Test SQLite and PostgreSQL separately using isolated test databases.
6. Keep `AI_CORE_ENTRY_AUTHORITY_READY = false` until all checks pass. Keep production activation and `AI_CORE_LIVE_APPROVED` off absent separate explicit user approval.

## Safety status
- Current branch entry lock remains in place.
- No AI Core source has yet been ported into the current branch.
- No Railway deployment, merge to main, OANDA API call, or trade execution was performed.
