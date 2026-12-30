# FOREX ENGINE PRO — close lifecycle integration candidate

Date: 2026-12-18

## Implemented in this candidate

- Live close requests capture OANDA `lastTransactionID` before submitting a close.
- A durable close intent is written before the broker request.
- A successful OANDA fill is validated and persisted as `CONFIRMED`; uncertain outcomes are persisted as `UNKNOWN`.
- Five Live close paths use the broker transaction ID and an idempotent durable `trade_close` commit before local cleanup.
- Startup recovery runs before the main loop and reconciles pending close intents against OANDA transaction history.
- If recovery is not clean, new entries are blocked while open-position management continues.
- Recovery marks an intent `RESOLVED` after the close is reconciled.
- PostgreSQL INSERT statements for tables whose primary key is not `id` explicitly use `RETURNING <primary_key>` to avoid the adapter's implicit `RETURNING id` behavior.

## Verification

- JavaScript syntax check: all `.js` files passed `node --check`.
- AI Core + execution test suite: 241/241 passed.
- Live close integration tests: 3/3 passed (included in the 241 tests).
- PostgreSQL adapter SQL smoke test with a mocked `pg` pool: migration and close-intent SQL passed; no AI Core INSERT lacked an explicit RETURNING clause.

## Not verified / not done

- No live OANDA Practice end-to-end test was run; credentials were not available in this local workspace.
- No real PostgreSQL staging database migration was run.
- No Railway deployment was made.
- No GitHub commit was made. The GitHub integration cannot read this local workspace's files, and this runtime has no outbound DNS/network access to GitHub for a direct push. A separate opt-in AI CORE host integration has since been added to the candidate `telemetry/server.js`; see `AI_CORE_HOST_INTEGRATION_2026-12-18.md`.
- This candidate is based on the earlier R1 snapshot, which contains additional differences from the currently uploaded `main` beyond the close-lifecycle changes. It is not a drop-in replacement for production `main` and must not be deployed wholesale.
- The repository's current cooperative entry gate is retained. This work does not replace all legacy Live strategy/exit authority with a single AI Core execution policy.

## Safety

No broker orders were submitted. No production database was migrated. No Railway settings or production files were changed. Live trading was not enabled.
