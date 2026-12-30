# Broker gateway reuse audit — 2026-12-18

## Change made
- Added a lazily initialized `getLiveBrokerPort()` in the Live entrypoint.
- Startup close recovery now uses the same Live-owned broker gateway as the central AI runtime for transaction lookup, transaction-history scans, and open-trade snapshots.
- Central AI runtime reuses that same gateway instance; it no longer constructs a second gateway.
- This removes the separate direct-HTTP OANDA history path from startup recovery and prevents duplicated gateway construction.

## Verification
- Full AI Core / execution / integration test command: 248 tests, 248 passed, 0 failed.
- `node --check` over all JavaScript files outside `node_modules` and `.git`: passed.
- No real OANDA order was sent.
- No GitHub or Railway changes were made.

## Remaining observations
- `index.js` still contains direct OANDA HTTP calls for legacy helpers and telemetry/market-outcome collection. Legacy `placeTrade`, `closeTrade`, and `manageTrades` are guarded by unconditional throws before their old bodies; the central main loop invokes only `aiCore.runCycle` and has no legacy fallback.
- Some read-only telemetry helpers still call OANDA directly from the Live process. They do not constitute an AI Core broker connection, but the broader codebase is not yet reduced to a single HTTP callsite. Further consolidation requires tracing every helper's callers and preserving telemetry behavior.
- `createCentralLiveRuntime` requires an execution policy with hard risk fields (daily loss, drawdown, gross exposure, max open positions, max daily trades, margin availability, max risk, instrument precision/stop/unit specifications). These are active safety validations, not merely UI preferences. Do not remove them without an explicit, separately reviewed risk design.
- Current changes are local only. Production Railway and GitHub remain unchanged.
