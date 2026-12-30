# FOREX ENGINE PRO — integration progress (2026-12-17)

## Implemented in this candidate copy

- `telemetry/index.js` now exposes `commitTradeClose`, `beginCloseIntent`, and `markCloseIntentResult`.
- Close lifecycle migrations are initialized lazily and once per process, after the base `events` table exists.
- Durable `trade_close` commits emit the committed event to the in-process telemetry emitter only after the database commit succeeds.
- Targeted durable-close and OANDA recovery unit tests pass: 10/10.

## Still not integrated / release blockers

- `index.js` does not yet call `commitTradeClose` from its five Live close paths.
- Live does not persist a close intent before broker submission, capture the OANDA transaction cursor, or mark timeout outcomes UNKNOWN.
- OANDA close recovery runtime is not mounted before the main loop; no startup readiness gate is active.
- The main loop still calls legacy `strategy()` and `manageTrades()`. AI Core is therefore NOT the sole trading decision authority.
- No verified account-bound risk provider or full AI Core composition root is mounted in Live.
- No OANDA Practice end-to-end test, Railway/PostgreSQL migration, deployed commit verification, or broker test was performed.

## Verification

Command:

`node --test ai-core/tests/*.test.js ai-core/tests/execution/*.test.js ai-core/tests/integrations/*.test.js ai-core/execution/tests/*.test.js`

Result: 241 tests total, 238 passed, 3 failed. The remaining three failures are the `live-close-integration` source-level checks described above. This candidate is not Live-ready and must not be deployed or used for trading.

Targeted tests:

`node --test ai-core/execution/tests/telemetry-close-commit.test.js ai-core/execution/tests/oanda-close-recovery-runtime.test.js`

Result: 10/10 passed.

## Safety boundary

This work changed only the local candidate copy. No GitHub push/merge, Railway deployment, production database migration, OANDA request/order, or Live activation was performed.
