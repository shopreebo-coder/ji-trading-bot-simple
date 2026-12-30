# FOREX ENGINE PRO — repair and integration test report

Date: 2026-12-28
Artifact: local integration candidate only; not deployed.

## Repairs completed

1. Corrected risk-unit conversion. `RISK_PERCENT` remains a legacy equity fraction (`0.01` means 1%). The AI Core policy now converts it to percentage points (`1.0` means 1%), matching `calculateForexRiskPercent`, `riskPercent` in commands, and the execution-side 0.02 percentage-point comparison. Added regression coverage.
2. Added a full local central-runtime integration test. It runs the actual central runtime with an in-memory SQLite database, mock Gemini-compatible output and a mocked Live broker port. It verifies Knowledge-to-AI-Core context, Live broker reads, central command generation, execution validation, one mock broker fill, and durable telemetry records. No external network request is made.
3. Removed the accidentally packaged `data/events.db` containing 112 old shadow/research events. The repaired package contains no `.db`, `.sqlite`, `.env`, or `.env.*` files.

## Test results

- AI Core + Live + execution + close recovery + broker boundary + new central-runtime E2E: **260 passed, 0 failed**.
- PostgreSQL-independent telemetry tests, run sequentially: **125 passed, 0 failed, 10 skipped**.
- JavaScript syntax: **191 files passed**.
- Combined: **385 passed, 0 failed, 10 skipped** across the supported local suites.

The 10 skipped telemetry tests explicitly require PostgreSQL. The full unfiltered telemetry command is not a valid PostgreSQL verification in this container: 18 PG-dependent test files cannot load `pg` because dependencies are not installed; 11 schema assertions require migrated PostgreSQL tables/indexes/JSONB; and 5 smoke assertions require a PostgreSQL `DATABASE_URL` plus migrated tables. No production DB migration was run to force these tests to pass.

## Integration audit

- Live's main loop calls only `aiCore.runCycle`; legacy `strategy()` and `manageTrades()` throw and have no fallback.
- The OANDA network boundary is the Live-owned broker gateway. AI Core receives a narrow broker port; it does not receive credentials or an HTTP client.
- The Live child passes the same gateway to the read/execution/recovery paths and the telemetry reconciler. The telemetry API parent explicitly constructs its reconciler with `oanda: null`.
- AI Core reads current broker snapshots through Live, reads active Knowledge artifacts from `knowledge_artifacts`, reads project/event history through the engine reader, and writes decisions/commands/experience through its store and telemetry event adapter.
- Shadow/Cooperative modules remain advisory/research only and cannot authorize or rewrite broker commands.
- The 3 GiB data budget remains in place: non-critical research/learning writes pause under pressure; critical decisions and execution/recovery records remain enabled; no automatic deletion is introduced.

## Remaining blockers before production cutover

1. Railway Live still deploys GitHub `main`, not this candidate. No push/merge/deploy was performed.
2. Gemini variables are staged but not deployed.
3. Railway currently exposes `RISK_PER_TRADE`, while the candidate reads `RISK_PERCENT`; Railway values are redacted. Confirm the exact meaning and value before mapping or setting it.
4. PostgreSQL migrations and the PostgreSQL-only integration suite remain unverified. The new Railway PostgreSQL database is online but still has no application schema.
5. Real OPEN requires a verified UTC midnight NAV baseline and validated Knowledge evidence. With a clean database, new entries remain blocked until that evidence is established.
6. Partial-close remains blocked until durable partial-close recovery is implemented.
7. No real OANDA Practice or Live request/order was sent. The new E2E test used only a mock broker.

This report confirms local code-level integration and mock execution only. It does not claim production deployment, live broker connectivity, or trading readiness.

> Superseded by `REPAIR_AND_INTEGRATION_REPORT_2026-12-29.md`, which records the second repair pass and updated verification results.
