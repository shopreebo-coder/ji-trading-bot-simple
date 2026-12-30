# FOREX ENGINE PRO — verification and repair record

## Additional repair: execution policy auto-configuration

The manually maintained `AI_CORE_EXECUTION_POLICY_JSON` requirement has been removed.
At Live startup, the Live-owned OANDA gateway requests account instrument metadata
for each configured symbol and derives display precision, pip size, minimum trade
units and unit increment. A missing, invalid or non-tradeable instrument blocks
startup. Scalar safety caps are explicit and documented in
`ai-core/CENTRAL_LIVE_CONFIGURATION.md`.

The exact UTC-day-start NAV baseline requirement remains unchanged. No current
intraday NAV or account balance is substituted for that value.

## Verification

- AI Core / execution / integration test suites: **254 passed, 0 failed**.
- JavaScript syntax checks across all project `.js` files: **passed**.
- OANDA metadata behavior: covered by mocked adapter tests only; no live OANDA API
  request was made in this repair session.
- No broker orders, GitHub push, Railway deployment, database migration, or live
  trading activation was performed.
