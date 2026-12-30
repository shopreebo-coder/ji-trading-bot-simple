# Single broker boundary remediation — 2026-12-18

## Changes
- Routed the active Live market/account read helpers (`getCandles`, `getOpenTrades`, `getSpread`, `getBalance`, `getAccountInfo`) through `getLiveBrokerPort()` instead of direct Axios/OANDA requests.
- Explicitly set `oanda: null` for the Telemetry API parent process's optional `TelemetryReconciler`. The parent process no longer creates an independent OANDA HTTP client from environment credentials. This leaves that optional research reconciler dormant until a Live-child-to-parent event bridge is implemented; durable AI Core close recovery remains owned by the Live child and uses the shared broker gateway.
- Added integration tests proving helper delegation, parent-process broker isolation, and central-AI-only main-loop behavior.

## Verification
- AI Core + execution + integration test suite: see `test-results.txt`; all tests passed.
- JavaScript syntax checks: all files passed.
- No OANDA orders were sent. No credentials were read or exposed by the tests.

## Remaining blockers before production connection
- The legacy `placeTrade`, `closeTrade`, and `manageTrades` bodies remain in `index.js` behind immediate hard throws. Their old unreachable bodies still contain direct Axios/OANDA statements; they are not called by `runBot`, but should be removed in a later cleanup after preserving required forensic/telemetry helpers.
- `TelemetryReconciler`'s optional parent-side OANDA polling is now dormant. To restore OANDA-side historical close telemetry without violating the single-Live-connection rule, implement a child-owned polling/event bridge and test it end-to-end.
- The candidate is not yet merged into the actual GitHub production repository. The existing production `main` and integration branch were previously verified identical at commit `795c9eb19559dae4df6b18aed6faee7bcc7296b8`.
- No Railway deployment, database migration, OANDA Practice/Live connectivity test, or real-money trade was performed.

## Safety
- No production files, Railway settings, OANDA account settings, or live trading state were changed.
- Do not enable live trading until the repository integration, DB migration/recovery tests, and controlled broker connectivity validation are complete.
