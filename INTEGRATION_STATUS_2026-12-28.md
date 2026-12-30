# FOREX ENGINE PRO — integration candidate status

**Date:** 2026-12-28  
**Artifact:** isolated integration candidate; not a production deployment.

## Integrated in this candidate

- One mandatory AI Core decision loop in `index.js`; the legacy `strategy()` and `manageTrades()` execution paths are disabled and there is no fallback.
- One Live-owned OANDA gateway shared by read, execution and close-recovery adapters.
- Durable command idempotency and close-intent lifecycle; ambiguous broker results are reconciled from OANDA transaction history and are never blindly resubmitted.
- Broker instrument constraints are read from OANDA metadata rather than guessed per instrument.
- Legacy Cooperative/Shadow endpoints are advisory-only and cannot authorise or modify broker execution.
- Practice broker execution is disabled unless `AI_CORE_PRACTICE_APPROVED=true` is separately set. Live execution additionally requires `AI_CORE_LIVE_APPROVED=true`. Neither approval flag is present in the current Railway variable list.
- The 3 GiB data-module budget is measured against the logical PostgreSQL database size; SQLite measures the DATA_DIR filesystem. Optional learning/research writes pause at 80%; unknown measurements fail closed. Critical decision, execution and recovery records remain enabled. No automatic deletion or backup rotation occurs.

## Important gates still active

1. A verified UTC day-start NAV baseline must be present for the exact account, UTC date and broker environment before an OPEN command can pass risk validation. The candidate does not invent or automatically backfill that baseline.
2. Validated Knowledge evidence is required for new entries. The newly cleared PostgreSQL database has no prior trade history; new entries remain blocked until the Knowledge Layer has sufficient validated evidence.
3. Partial-close execution remains blocked until durable partial-close recovery is implemented.
4. OANDA Practice end-to-end validation has not been run. No OANDA request or order was sent in this work.

## Verification performed locally — updated 2026-12-28

- AI Core, central Live authority, broker boundary, command ledger, close recovery and end-to-end mocked broker integration: **260 passed, 0 failed**.
- Telemetry tests that can run without PostgreSQL, executed sequentially against isolated SQLite state: **125 passed, 0 failed, 10 skipped**. Sequential execution is required because the SQLite fallback uses one shared file and parallel test workers can lock it.
- JavaScript syntax checks: **191 packaged files passed**.
- Added a full central-runtime integration test using an in-memory SQLite database, a mocked Gemini-compatible response and a mocked Live-owned broker port. It proves Knowledge artifacts are included in the model context, the AI Core creates the command, Live validates it, the broker adapter is called once, and the confirmed open is written to telemetry. No real OANDA or Gemini network call is made.
- Corrected a real risk-unit mismatch: legacy `RISK_PERCENT` is a fraction (`0.01` = 1%), while the independent account-currency calculator and command contract use percentage points (`1.0` = 1%). The policy now converts the legacy fraction once at startup. A regression test covers this conversion.
- The unfiltered telemetry run still cannot be considered a valid full PostgreSQL run in this container: 18 PostgreSQL-dependent files cannot load the declared `pg` package (dependencies are not installed), 11 schema assertions require migrated PostgreSQL tables/indexes/JSONB, and 5 smoke assertions explicitly require a PostgreSQL `DATABASE_URL` and schema. These are environment/test-harness blockers, not evidence that all PostgreSQL integration paths pass. Full PostgreSQL migration/CI verification remains outstanding.
- No production Railway migration or OANDA request/order was used for these tests.

## Current Railway state checked separately

- New PostgreSQL volume `postgres-volume-clean`: 5,000 MB, attached at `/var/lib/postgresql/data`.
- Latest database observation: PostgreSQL running; physical volume usage about 151.9 MB; logical database size about 7.9 MB. The application schema has not yet been deployed/migrated by this candidate.
- `ji-trading-bot-simple` still runs its existing successful deployment from 2026-12-12. `GEMINI_API_KEY` and `GEMINI_MODEL` remain staged and undeployed.

## Actions deliberately not performed

- No GitHub push or merge.
- No Railway deploy or commit of staged Gemini variables.
- No OANDA API call, Practice order, Live order or change to OANDA settings.
- No change to the six configured instruments.

This package is a locally verified integration candidate, not evidence of production readiness or trading profitability.


## Additional repair findings — 2026-12-28

- The first candidate ZIP unexpectedly contained `data/events.db` with 112 older shadow/research events. That database was removed from the repaired candidate so the new package cannot silently carry forward old local history. No database files are included in the repaired package.
- Railway's current variable-name list contains `RISK_PER_TRADE`, while this code and the existing `main` entrypoint use `RISK_PERCENT`. Railway values are withheld, so their units cannot be verified. Do not silently map this variable; before production cutover, confirm its meaning/value and set the candidate's `RISK_PERCENT` accordingly. Otherwise the documented 0.01 default (1% risk cap) applies.
- The Railway Live service still points to GitHub `main`; this candidate has not been pushed, merged, or deployed. `GEMINI_API_KEY` and `GEMINI_MODEL` remain staged, not active.
- The new PostgreSQL database is online and has no application tables/data yet; migration is a required cutover step and has not been run.
- OPEN remains blocked in real runtime until the exact verified UTC day-start NAV baseline and validated Knowledge evidence are present. Partial-close remains blocked pending durable partial-close recovery.
