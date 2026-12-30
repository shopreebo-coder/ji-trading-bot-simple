# FOREX ENGINE PRO — Railway / PostgreSQL integration checkpoint

Date: 2026-12-29

## Source candidate checked

`FOREX_ENGINE_PRO_AI_CORE_OWN_LEARNING_SHADOW_DETACHED_CANDIDATE_2026-12-29.zip`

## Local verification executed during this checkpoint

- `node --test ai-core/tests/*.test.js` — **106 passed, 0 failed**.
- `node --test telemetry/tests/unit/knowledgeAiCoreExperience.test.js telemetry/tests/unit/RuntimeModuleRegistry.test.js telemetry/tests/unit/RuntimeModuleRegistry.persistence.test.js` — **7 passed, 0 failed**.
- `node --test telemetry/tests/storage-budget.test.js telemetry/tests/storage-write-guard.test.js` — **9 passed, 0 failed**.
- Combined distinct tests in these three commands: **122 passed, 0 failed**.

These are local unit/contract tests. They do not prove Railway PostgreSQL, Gemini network, or OANDA connectivity.

## Railway production environment read-only check

Project: `resplendent-generosity`
Environment: `production`

- Live Bot (`ji-trading-bot-simple`) latest deployment: `d7049162-d79b-4628-bbbd-38526cdae0ab`, SUCCESS, created 2026-12-12.
- PostgreSQL (`Postgres-7-Fi`) latest deployment: `c8fd7517-863b-45ca-9d6b-507886dbcb66`, SUCCESS, created 2026-12-28.
- Redis latest deployment: `7e0c131d-d1ed-4150-a01a-fbe20837a62c`, SUCCESS, created 2026-09-05.
- Existing staged patch `1fe6b910-52d8-4999-beb3-b413be5c93e8` is still STAGED and contains 3 changes: a Live service resource update and `GEMINI_MODEL` / `GEMINI_API_KEY` variable changes.

**Do not accept this staged patch yet.** It targets the existing Live service whose deployed source is still the old `main` branch. Accepting it would not deploy the new AI Core candidate and could change the old service's resource configuration without the new source being present.

## Integration gates still open

1. Push the complete source candidate to a separate GitHub integration branch; preserve `main`.
2. Run the PostgreSQL CI workflow against PostgreSQL 16, including migrations, Knowledge Layer writes/reads, runtime setting persistence, and restart recovery.
3. Confirm the 3 GiB data budget against actual PostgreSQL database size. Current behavior measures usage and throttles non-critical writes; it does not automatically compact/delete data. A separate transactional consolidation/retention implementation is still needed before claiming automatic data reclamation.
4. Deploy the candidate only after the separate branch and PostgreSQL CI pass, then verify Gemini and Live in a non-ordering state.
5. Authorize a bounded OANDA Practice connection and controlled order lifecycle test separately.
6. Keep real-account trading disabled until the final explicit approval.

## Safety / change record

This checkpoint used Railway read-only status only. No Railway variables, staged changes, services, deployments, GitHub branches, commits, or broker orders were modified.
