# FOREX ENGINE PRO — repair pass 2

Date: 2026-12-29
Artifact: local candidate only. GitHub and Railway production were not changed.

## Work completed against the four outstanding blockers

### 1. PostgreSQL migrations and tests

- `pg` was already declared in `package.json`; the previous local test container had no installed dependencies and no PostgreSQL server. This was an environment limitation, not a missing runtime dependency.
- Added migration `007_ai_core_verified_day_start_baselines.sql`. It creates the exact account/day/environment NAV baseline table additively and idempotently. It does not seed or fabricate any NAV value.
- Registered migration 007 in the startup migration sequence.
- Added a second migration check in the Live child before AI Core initialization. The supervisor also performs the same idempotent migration sequence before spawning Live.
- Added `scripts/run-postgres-migrations.js` and `.github/workflows/postgres-integration.yml`. CI uses a disposable PostgreSQL 16 service, applies migrations, then runs the AI Core and full telemetry suites. This workflow has not yet run because this candidate has not been pushed to GitHub.

### 2. Risk configuration

- Added explicit normalization for `RISK_PER_TRADE`.
- `RISK_PERCENT` remains a fraction (`0.01` = 1%).
- `RISK_PER_TRADE` now requires `RISK_PER_TRADE_UNIT=fraction` or `percent`; values such as `1%` are self-describing.
- Ambiguous or conflicting values fail closed. Railway OAuth withholds the actual value, so its unit cannot be safely inferred. The deployment needs one confirmed unit before it can start.

### 3. Gemini configuration

- Verified that `GEMINI_API_KEY` and `GEMINI_MODEL` are consumed by the Model Gateway, which uses the Gemini OpenAI-compatible endpoint when `AI_BASE_URL` is absent.
- Added tests for Gemini variable mapping and explicit AI_* override precedence.
- Railway already has the two Gemini variables staged. They remain staged and undeployed; accepting the patch now would deploy the old `main` branch, not this candidate.
- No real Gemini request was sent because the key value is redacted and the candidate is not deployed.

### 4. NAV baseline and Knowledge bootstrap

- Added the persistent PostgreSQL baseline schema and a guarded import script for a real OANDA statement or exact midnight snapshot. The importer requires matching account/environment, exact UTC midnight, positive NAV and an evidence reference; conflicting rows cannot be overwritten. The system does not substitute current NAV or fabricate a baseline.
- Tightened the entry evidence gate: only a `patterns/validated` artifact with at least one pattern containing at least 30 resolved outcomes and positive realized expectancy can satisfy Knowledge evidence.
- Excluded `testSimulation=true` outcomes from validated pattern aggregation.
- Shadow LAB may collect research observations for Knowledge, but it has no execution authority. The clean database must accumulate enough real, non-synthetic resolved evidence before new OPEN commands are allowed.

## Local verification

- AI Core test suite: **218 passed, 0 failed**.
- Selected PostgreSQL-independent telemetry tests: **123 passed, 0 failed**.
- JavaScript syntax checks: **197 files passed**.
- PostgreSQL integration suite: **not run locally** — no PostgreSQL server or installed `pg` package in this container. The new GitHub Actions workflow is prepared but has not executed.
- No OANDA request/order was sent. No database migration was run against Railway production. No deployment or GitHub push was performed.

### 5. New Practice risk limit

- The user approved a new candidate default risk limit of **0.25% per position**.
- `RISK_PERCENT` is explicitly defined as a fraction, so the candidate uses `0.0025` and the policy receives `0.25` percentage points.
- The candidate default is now `0.0025`; the Practice Railway configuration should explicitly set `RISK_PERCENT=0.0025` and remove the obsolete `RISK_PER_TRADE` variable when the candidate is later deployed.
- Position and daily-entry defaults remain 3 open positions and 3 daily entries. This is a candidate configuration only; Railway has not been changed.

## Remaining items requiring external evidence or approval

1. When the candidate is ready for deployment, replace the obsolete Railway `RISK_PER_TRADE` setting with explicit `RISK_PERCENT=0.0025`; do not deploy the current old-main staged patch.
2. Run the guarded baseline importer with the exact UTC-midnight NAV from a verifiable OANDA account snapshot/statement for the correct account and environment. This value cannot be reconstructed from the current intraday NAV without making an unsupported assumption.
3. Resolve the Knowledge bootstrap deadlock. No artificial artifacts are seeded and no evidence gate is relaxed automatically.
4. Run the PostgreSQL CI workflow after the candidate is committed to GitHub.
5. Partial-close recovery remains a separate outstanding blocker.

This report does not claim production readiness, broker execution readiness, or successful live trading.


## 2026-12-29 risk-configuration follow-up

- User approved a 0.25% per-position risk cap for the new Practice candidate.
- Updated the no-override candidate default from 1.0% to 0.25% (`0.0025` fraction).
- Added a Practice configuration template with the six retained instruments, 3 open positions, 3 daily entries, and broker execution approval flags disabled.
- Focused central Live configuration tests: **9 passed, 0 failed**.
- AI Core test suite (`node --test tests/*.test.js tests/execution/*.test.js`): **168 passed, 0 failed**.
- No Railway variables were changed, no GitHub branch was pushed, no deployment or OANDA request/order was made.


## Scope not yet completed

This follow-up changes the risk limit and documents the proposed Practice variables only.
It does **not** yet remove the legacy Shadow Lab / Shadow Engine imports and telemetry
paths from the candidate. Those components still require a separate dependency audit
and controlled removal/disablement before the candidate can be called aligned with the
requested lean architecture. No unsupported feature-flag variable has been invented.


## 2026-12-29 — Reversible legacy Shadow switches

Added two independent master switches, both OFF by default in the Practice template:

- `SHADOW_LAB_ENABLED=off`: stops only the optional Shadow Lab research reconciler.
- `SHADOW_ENGINES_ENABLED=off`: disables Shadow A/B/C/D, Shadow M, Shadow D Meta,
  and the child-process Shadow Gate as one group.

Both groups are reversible through the existing runtime-control API:
`POST /api/modules/shadow-lab/runtime` and
`POST /api/modules/shadow-engines/runtime`, with `{ "enabled": true|false }`.
`GET /api/modules/status` reports module state. The two switches are independent;
turning off the research reconciler does not disable the Shadow Engines group.
The Knowledge Layer, required telemetry, AI Core, and Live-owned broker gateway
are not included in either switch. No old data is deleted.

Focused verification on 2026-12-29: RuntimeModuleRegistry, Shadow runtime, and
master-switch tests — 9 passed, 0 failed. PostgreSQL integration and Railway
production validation remain outstanding. No GitHub push, Railway variable change,
migration, deployment, or OANDA request/order was performed.

## 2026-12-29 follow-up: Shadow master-switch lifecycle correction

A follow-up audit found that the legacy `ShadowLab` singleton was still started
unconditionally during supervisor startup, even when `SHADOW_ENGINES_ENABLED=off`.
This bypassed the new master switch. The startup call was moved into the
`shadow-engines` runtime lifecycle. `ShadowLab.start()` is now idempotent and
tracks its timers; `ShadowLab.stop()` clears its scheduled and recurring timers.
The Shadow Engines master switch now starts/stops the legacy A/B/C/D polling
orchestrator together with Shadow M and the child-process runtime gates.
The independent `SHADOW_LAB_ENABLED` flag continues to control only the separate
research reconciler. This correction is local to the candidate; Railway and
GitHub were not changed.

Validation after correction: `node --check telemetry/server.js`,
`node --check telemetry/shadowlab.js`, and the focused Shadow master-switch/runtime
tests passed (7/7). This does not constitute full PostgreSQL integration or
production validation.

## Runtime switch persistence follow-up

- Added PostgreSQL/SQLite-backed `runtime_module_settings` persistence to `RuntimeModuleRegistry`.
- On supervisor startup, persisted module states override first-start environment defaults and hydrate the cross-process runtime-control file used by the child bot.
- Runtime API changes are stored after the lifecycle transition succeeds.
- Added a restart-persistence unit test.
- Validation: RuntimeModuleRegistry, shadow master switch and shadow runtime suites: 9/9 passed; persistence test: 1/1 passed; syntax checks passed for changed server/registry files.
- This is code-level validation only. Full PostgreSQL integration and Railway restart validation remain outstanding. No Railway or GitHub changes were made.
