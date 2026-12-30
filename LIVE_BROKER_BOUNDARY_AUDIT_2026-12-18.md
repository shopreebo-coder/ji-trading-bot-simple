# FOREX ENGINE PRO — Live broker boundary audit
Date: 2026-12-18

## Changes in this audit
- Replaced the three active OANDA pricing HTTP calls in `checkBlockedOutcomes()` and `checkAlmostTradeOutcomes()` with `getLiveBrokerPort().getPrice(...)`.
- These functions are telemetry-only and are invoked after a successful central AI cycle. Their read requests now use the same Live-owned broker gateway as AI Core snapshots and execution.
- Added `ai-core/tests/integrations/live-legacy-paths-disabled.test.js` to assert that legacy `placeTrade`, `closeTrade`, `manageTrades`, and `strategy` fail closed at function entry, and that active telemetry price lookups use the shared gateway.

## Verification
- Full AI Core/execution/integration test suite: 250 passed, 0 failed.
- New legacy-path/gateway tests: 2 passed, 0 failed.
- `node --check` over every JavaScript file: passed.
- No OANDA orders were sent by these checks.

## Remaining direct HTTP references
`index.js` still contains direct OANDA calls inside legacy helpers (`getCandles`, `getOpenTrades`, `getSpread`, `getBalance`, `getAccountInfo`) and legacy execution/management bodies (`placeTrade`, `closeTrade`, `manageTrades`). The latter three trading functions and `strategy` have immediate fail-closed throws at the start of their bodies, and the main loop invokes only `aiCore.runCycle(...)`. The legacy helper functions are only referenced by those disabled legacy paths. These unreachable bodies remain in the source and should be removed or fully refactored in a separate cleanup before claiming the source contains literally one OANDA network boundary.

The other `axios.post` calls in `index.js` target the separate cooperative telemetry service, not OANDA.

## Architecture qualification
Live constructs and owns the OANDA gateway and passes the narrow `brokerPort` to AI Core. This is module-level ownership within the same Node.js process, not process isolation. AI Core does not receive the OANDA API key or HTTP client.

## Not performed
- No GitHub commit or push.
- No Railway deployment or production environment change.
- No OANDA Practice or live order test.
- No real account activation or order submission.
