# FOREX ENGINE PRO — Central AI Core Integration Report

Date: 2026-12-18
Status: local integration candidate; not deployed

## Architecture implemented

- `index.js` now initializes close recovery first, then requires the central AI Core runtime before entering the Live loop.
- The Live loop invokes only `aiCore.runCycle()`. It no longer invokes legacy `strategy()` or `manageTrades()`; both legacy entry points now immediately throw if called, and there is no legacy decision fallback.
- `telemetry/server.js` performs mandatory central-AI/OANDA/risk-policy configuration preflight before spawning the bot. `AI_CORE_ENABLED` is no longer used to decide whether Live has a brain.
- The central runtime composes the Gemini-compatible model gateway, OANDA market/account snapshot provider, account-risk provider, durable command ledger, and Live-owned OANDA execution host.
- AI Core decisions become executable only when the central execution policy is active and the model decision passes the AI Core risk gate. The execution host independently revalidates the exact market/account snapshot, command TTL, instrument constraints, exposure, drawdown, daily loss, daily trade cap and margin.
- Memory persistence and the Knowledge Layer are mandatory startup dependencies. PostgreSQL migrations and memory recovery complete before the Knowledge Manager and Live bot start. AI Core receives recent observations, recent per-symbol trade experiences, and active Knowledge Layer artifacts as model context. Missing validated knowledge evidence blocks new entries but does not prevent decisions on existing positions.
- Full CLOSE commands write a durable close intent before OANDA submission, require the exact OANDA fill and trade identity, commit the close event idempotently, and resolve the intent. Startup recovery reconciles unresolved close intents before new entries.
- Unknown broker command submissions are retained in the durable command ledger and block new entries. Existing positions remain available for central AI management.
- Partial-close commands are vetoed until durable partial-close recovery is implemented. This is an explicit limitation, not a silent fallback.
- Gemini configuration is supported through `GEMINI_API_KEY` and `GEMINI_MODEL`, using Google's OpenAI-compatible endpoint by default; an explicit OpenAI-compatible provider can also be supplied.

## Required Railway configuration

See `ai-core/CENTRAL_LIVE_CONFIGURATION.md`.

Required values include OANDA credentials, `SYMBOLS`, a Gemini (or OpenAI-compatible) model configuration, and a complete per-instrument `AI_CORE_EXECUTION_POLICY_JSON`.

Before an OPEN command can pass the risk gate, a verified exact UTC-day-start NAV baseline must exist in `ai_core_verified_day_start_baselines` for the correct account, day and environment. The runtime never substitutes an intraday NAV. Missing baseline blocks new entries while existing positions can still be managed.

OANDA Live requires the separate `AI_CORE_LIVE_APPROVED=true` setting. This project change does not set that variable and does not activate Live trading.

## Verification

- JavaScript syntax check: PASS for all JavaScript files under `ai-core/` and `telemetry/`, plus root `index.js`.
- Central AI Core, execution, integration and close-recovery test suites: 246/246 PASS.
- JavaScript syntax check: PASS for all JavaScript files under `ai-core/` and `telemetry/`, plus root `index.js`.
- Additional all-source AI Core/telemetry test run: 364 PASS, 34 FAIL, 10 skipped. Failures are in legacy telemetry child-process tests that exit before assertions in this environment and PostgreSQL-specific schema tests run against the local SQLite adapter (`information_schema` / `pg_indexes` unavailable). They are not represented as passing.
- No authenticated OANDA Practice E2E was possible because no OANDA credentials were available in the local workspace.
- No Railway PostgreSQL migration or staging verification was performed.

## Deployment state

- No GitHub commit or push was performed.
- No Railway deployment or environment-variable change was performed.
- No production database migration was performed.
- No OANDA order was submitted.

This archive is an integration candidate, not a production-certified release. Practice E2E and PostgreSQL staging verification remain required before deployment.
