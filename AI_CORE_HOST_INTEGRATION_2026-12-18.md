# FOREX ENGINE PRO — AI CORE host integration report

Date: 2026-12-18

## Implemented

- Integrated the existing central AI CORE host into `telemetry/server.js` as an opt-in component.
- Startup checks `AI_CORE_ENABLED=on`; default remains OFF and does not initialize or migrate AI CORE tables.
- Before mounting the API, startup requires an `AI_CORE_INTERNAL_TOKEN` of at least 32 bytes and a configured OpenAI-compatible provider (`AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`).
- The host uses the existing telemetry DB adapter, the allowlisted read-only FOREX event reader, and the root-confined allowlisted project reader.
- Authenticated API mounts at `/api/ai-core`; router retains bearer-token authentication, rate limits, request-ID replay protection and bounded JSON input.
- AI CORE startup is additive and failure-isolated: initialization errors are logged and do not prevent the existing telemetry supervisor from starting.
- Existing startup ordering initializes the optional AI CORE before runtime modules and bot spawn.
- The host reports observe/recommend only. It does not have broker credentials, order placement, position modification, or Live execution authority.

## Verification

- `node --check telemetry/server.js`: PASS.
- AI CORE and execution test suite: 241/241 PASS.
- Existing host-adapter tests verify database composition, project path allowlisting and feature-flag behavior.

## Required deployment environment

Set these only after generating/storing the token securely in Railway variables:

- `AI_CORE_ENABLED=on`
- `AI_CORE_INTERNAL_TOKEN` — random secret, at least 32 bytes
- `AI_BASE_URL`
- `AI_API_KEY`
- `AI_MODEL`

If any required setting is missing, AI CORE does not mount. Do not put credentials in Git or this report.

## Explicitly not implemented / not verified

- AI CORE is not yet the sole Live trading decision authority. `index.js` still contains legacy `strategy()` and `manageTrades()` authority and the existing cooperative entry gate.
- No AI CORE decision is connected to OANDA order execution. This is deliberate: `createDecisionCommand` currently refuses recommendations that are not explicitly executable and approved; the host is observe/recommend only.
- No provider request was made because no provider credentials/configuration were available in the local workspace.
- No real PostgreSQL migration, OANDA Practice E2E, GitHub commit, Railway deployment, or live trading action was performed.

## Safety

No broker orders were submitted. No production database was migrated. No Railway settings or production files were changed. Live trading remains unchanged.
