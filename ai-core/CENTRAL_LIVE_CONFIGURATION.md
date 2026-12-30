# FOREX ENGINE PRO — mandatory central AI Core configuration

The Live process has one decision authority: AI Core. The legacy `strategy()` and
`manageTrades()` functions are not called by the Live loop. There is no observer,
optional, or legacy decision fallback.

Required environment variables:

- `OANDA_ENV=practice` for validation. Broker execution remains disabled until
  `AI_CORE_PRACTICE_APPROVED=true` is separately supplied. Live endpoint is
  rejected unless `AI_CORE_LIVE_APPROVED=true` is explicitly supplied. With no
  approval flag, the central AI Core can analyse and record decisions but every
  broker command is rejected before the OANDA execution boundary.
- `OANDA_API_KEY`, `OANDA_ACCOUNT_ID`, `SYMBOLS`, `TIMEFRAME`.
- Either `GEMINI_API_KEY` + `GEMINI_MODEL`, or `AI_BASE_URL` + `AI_API_KEY` + `AI_MODEL`.
- Existing scalar limits: `MAX_OPEN_TRADES`, `MAX_DAILY_TRADES`, and exactly one risk variable.
  `RISK_PERCENT` is a fraction of equity (`0.01` = 1%). The central policy converts it to percentage points (`1.0` = 1%). If the deployed service uses `RISK_PER_TRADE`, set `RISK_PER_TRADE_UNIT` explicitly to `fraction` (`0.01` = 1%) or `percent` (`1` = 1%). A value with a `%` suffix is also explicit (for example `1%`). The runtime refuses ambiguous risk units and refuses simultaneous `RISK_PERCENT` + `RISK_PER_TRADE`. For the new candidate, the default is `0.0025` (0.25% of equity), with 3 open positions and 3 daily entries. Set `RISK_PERCENT=0.0025` explicitly in the Practice environment so the effective policy is visible in Railway. Do not carry forward the legacy `RISK_PER_TRADE=0.003`; it is not part of the new configuration.

The Live-owned OANDA gateway now fetches `/v3/accounts/{accountID}/instruments`
for every configured symbol at startup. It derives display precision, minimum
trade size, trade-unit increment and pip size from the account's actual instrument
metadata. If a symbol is absent, non-tradeable, or metadata is invalid, startup
fails closed. No per-symbol precision/minimum-size JSON needs to be manually
maintained in Railway.

The safety policy currently applies fixed caps of 2% daily loss, 5% drawdown and
100% gross exposure, with stop-loss tightening only. These are software policy
limits, not guarantees against loss. The instrument minimum stop distance used by
the validator is one pip (`10 ** pipLocation`) as a conservative engineering
floor; it is not represented as OANDA's universal broker-enforced minimum stop
order distance. OANDA may still reject an order under its own rules.

Before any OPEN command can pass risk validation, a separately verified exact UTC
midnight NAV baseline must exist in `ai_core_verified_day_start_baselines` for the
correct OANDA account, UTC day and environment. Migration 007 creates this table
idempotently; it does not seed or fabricate equity. To import a verifiable statement
or exact midnight snapshot, use `scripts/import-verified-nav-baseline.js` with the
`AI_CORE_BASELINE_*` variables documented in the script. The import requires the
same account and environment as `OANDA_ACCOUNT_ID` / `OANDA_ENV`, a positive NAV,
`observed_at = YYYY-MM-DDT00:00:00.000Z`, a supported OANDA source, and a non-empty
evidence reference. Set `AI_CORE_BASELINE_ACCOUNT_ID`,
`AI_CORE_BASELINE_ENVIRONMENT`, `AI_CORE_BASELINE_UTC_DAY`,
`AI_CORE_BASELINE_OBSERVED_AT`, `AI_CORE_BASELINE_EQUITY`,
`AI_CORE_BASELINE_SOURCE`, and `AI_CORE_BASELINE_EVIDENCE_REF`, then run
`node scripts/import-verified-nav-baseline.js`. Conflicting existing rows are never
overwritten. The runtime never substitutes current NAV for a missing day-start baseline. Until one exists,
OPEN commands are rejected; existing positions can still be managed and closed by
AI Core.

Knowledge evidence is strict: only a non-synthetic `patterns/validated` artifact
containing at least one pattern with at least 30 resolved outcomes and positive
realized expectancy can unlock new entries. Simulated test outcomes are excluded.
The current ShadowLabManager only reconciles existing `trade_open` / `trade_close`
events; it does not generate paper-trade outcomes. Therefore a clean database with
no prior trades cannot bootstrap this evidence while the entry gate remains closed.
Do not seed fabricated artifacts or disable the gate silently. A separate, explicitly
approved Practice-only bootstrap policy or validated historical replay from fresh
market data is required before first entry can be enabled.

The host refuses to start if model configuration, account credentials, or OANDA
instrument metadata are missing. OANDA Live is not enabled by this change;
Practice must be validated first.


## Candidate Practice template

`PRACTICE_CONFIGURATION_TEMPLATE.env` contains the proposed non-secret settings:
Practice endpoint, the six retained OANDA instruments, `RISK_PERCENT=0.0025`,
three simultaneous positions, three daily entries, and both execution approval
flags set to `false`. It is a reference only; it has not been applied to Railway.


## Reversible legacy-module switches

The candidate keeps legacy research code installed but defaults both master switches OFF:

- `SHADOW_LAB_ENABLED=off` disables only the Shadow Lab research reconciler.
- `SHADOW_ENGINES_ENABLED=off` disables Shadow Engines A/B/C/D, Shadow M,
  Shadow D Meta and the child-process Shadow Gate as one group.

The switches are independent and reversible: disabling Shadow Lab does not prevent the Shadow Engines group from being enabled later. They do not delete historical data,
remove migrations, or disable the central Knowledge Layer, required telemetry,
Live-owned broker gateway, or AI Core. Enabling either group requires a reviewed
configuration change and a controlled restart; no production activation is implied.

Runtime controls (after the supervisor is running):

- `POST /api/modules/shadow-lab/runtime` with `{"enabled":false|true}` controls only the Shadow Lab research reconciler.
- `POST /api/modules/shadow-engines/runtime` with `{"enabled":false|true}` controls Shadow Engines A/B/C/D, Shadow M, Shadow D Meta and the Shadow Gate together.
- `GET /api/modules/status` reports the current runtime state. A successful HTTP response is required before treating a toggle as applied.

The environment variables provide first-start defaults. Runtime API changes are persisted
in the `runtime_module_settings` table and restored by the supervisor on restart; the
child-process gate file is then hydrated from those persisted settings. On Railway this
requires the configured PostgreSQL database. If the persistence read fails, startup must
fail rather than silently applying a different module state. Keep both environment defaults
OFF as the safe first-start configuration.

### Runtime Shadow switch persistence note (2026-12-29)

The runtime switch registry persists `module_id`, `enabled`, and `updated_at` through the configured telemetry DB adapter. The upsert explicitly uses `RETURNING module_id` so the PostgreSQL adapter does not append its generic `RETURNING id` clause (the settings table has no `id` column). The cross-process runtime-control JSON file is a process hand-off/cache; the database row is the restart source of truth. A real Railway PostgreSQL restart test is still required before production approval.
