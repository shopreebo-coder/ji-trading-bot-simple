# Integration changes — 2026-12-28

- Added `telemetry/storage-budget.js` with a 3 GiB logical data budget and explicit PostgreSQL/SQLite measurement scopes.
- Wired storage status into telemetry database stats and `GET /api/storage/budget`.
- Paused non-critical AI observations, agent-run traces, trade-experience ingestion and Shadow LAB research writes when budget is constrained; retained critical decisions and broker recovery records.
- Removed automatic backup deletion/rotation; the budget never deletes historical records.
- Added a separate `AI_CORE_PRACTICE_APPROVED=true` gate; with no approval, the AI Core can analyse but the broker dispatcher rejects every command before OANDA.
- Kept `AI_CORE_LIVE_APPROVED=true` as a separate live-environment approval.
- Hardened legacy Cooperative/Shadow routes so they remain advisory-only and cannot authorise or change execution.
- Added tests for storage thresholds, fail-closed measurement, optional-write pause, no OANDA call without approval and central authority boundaries.

## Repair pass — 2026-12-28 (risk contract and integration verification)

- Normalized the risk-unit contract: `RISK_PERCENT` remains a fraction (`0.01` = 1%), while AI Core command `riskPercent` and the independent FX risk calculator use percentage points (`1.0` = 1%). The Live policy now converts the legacy fraction once; the model prompt and configuration contract state the unit explicitly.
- Added regression coverage for the risk conversion and a central-runtime E2E test using in-memory SQLite, mocked Gemini-compatible output, and a mocked Live-owned broker. It verifies a single AI Core OPEN decision passes Live safety checks, receives one mock fill, and persists its telemetry lifecycle.
- Removed the accidentally included local `data/events.db` (112 legacy shadow/research events) from the deliverable. No local DB is bundled.
- Local verification: 260 AI Core/Live/execution tests passed; 125 PostgreSQL-independent telemetry tests passed; 10 PostgreSQL-dependent telemetry tests skipped; 191 JavaScript syntax checks passed.
- Production GitHub/Railway code and variables were not changed. PostgreSQL migration/CI, actual OANDA Practice connectivity and Gemini network connectivity remain unverified.
