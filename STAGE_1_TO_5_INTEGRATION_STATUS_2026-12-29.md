# FOREX ENGINE PRO — stages 1–5 integration status

Date: 2026-12-29 (updated after cold-start correction)

## Changes in this candidate

- Runtime module registry rolls back a process-local lifecycle change if durable settings persistence fails. Cross-process control state is published only after the database write succeeds.
- Added regression coverage proving failed persistence restores the previous lifecycle state and does not publish the child-process control flag.
- Removed bundled `data/events.db`; the new system must start from its clean database and must not import old local telemetry.
- Removed the fixed `patterns/validated` / 30-resolved-outcomes prerequisite from AI Core OPEN decisions. Empty Knowledge Layer is now a supported cold-start state; the model is instructed to reason from current market/account facts, explicitly account for uncertainty, and learn from new AI Core observations and confirmed Live trade outcomes. The independent risk, broker-state, sizing, stop-loss/take-profit and execution validation gates remain in place.
- Updated decision tests to cover cold-start entry consideration and prove no hard-coded 30-trade/Shadow artifact gate remains.

## Tests run in this environment

- AI Core suite: 219 passed, 0 failed.
- Combined AI Core + telemetry unit suite excluding PostgreSQL-only schema smoke test: 337 passed, 14 failed. Failures are in legacy PostgreSQL schema-dependent suites run against the local SQLite adapter, which does not provide PostgreSQL `information_schema`, `pg_indexes`, PostgreSQL CHECK/index behavior, or all PostgreSQL SQL syntax. These failures are not counted as passes and require the PostgreSQL CI workflow.
- Full combined run including PostgreSQL-only smoke test: 340 passed, 19 failed; the additional failures are expected from running PostgreSQL-only checks without a PostgreSQL `DATABASE_URL`/`USE_PG=true` environment. This is not a successful full-suite run.
- No live Railway PostgreSQL integration test was run.

## Remaining integration work — do not claim complete

1. Fully detach Shadow Lab and Shadow Engines from the new runtime, learning inputs, and decision path. The current source still contains legacy Shadow lifecycle and telemetry routes; default-off switches are not the same as architectural removal. Keep the legacy code reversible for now, but ensure it cannot influence AI Core.
2. Implement and test AI Core-owned experience consolidation: capture its own market observations, decision context, confirmed Live execution/outcome events, learning revisions and provenance. Do not read old Shadow artifacts as learning input.
3. Implement the 3 GB data-budget policy with explicit separation of raw observations, consolidated knowledge, durable trade/audit records and recovery state. Only safely consolidated raw data may be pruned; never prune unresolved execution/recovery or required audit records. A hard cap must stop or throttle non-critical ingestion before critical records are affected.
4. Run PostgreSQL migrations, writes, reads, restart recovery and budget enforcement against Railway PostgreSQL (or the PostgreSQL CI service). Local SQLite results are not a substitute.
5. Verify Gemini configuration and AI Core decision loop on Railway without enabling broker orders.
6. Verify OANDA Practice connectivity, account snapshot, symbol metadata, command idempotency and controlled order lifecycle. Practice execution requires explicit Practice authorization and a controlled test window.
7. Only after the above, prepare the separate final real-account activation step. Real trading must remain disabled until separately approved.

## Safety state

- No Railway changes or deployment were made.
- No GitHub push or merge was made.
- No OANDA API request or order was made.
- The candidate does not authorize live trading by itself.

## Follow-up repair — own AI Core learning and Shadow detachment

A follow-up candidate change was made after identifying that the previous Knowledge Layer artifact catalog still read Shadow research tables. The catalog now publishes only `ai_core/live_trade_experience`, built from the AI Core's own persisted Live experience table. Legacy Shadow and Selected modules are force-disabled, non-toggleable, and stale persisted ON settings cannot reactivate them. Empty experience state is valid cold start and does not fabricate data or block first-entry decisions.

Verification after this change: 226 AI Core and targeted runtime/knowledge tests passed, 0 failed. PostgreSQL/Railway, Gemini network, OANDA Practice, and full 3 GiB compaction behavior remain unverified. See `docs/reports/AI_CORE_OWN_LEARNING_AND_SHADOW_DETACHMENT_2026-12-29.md`.
