# FOREX AI CORE — Consolidated Agent Foundation v1.0

This is a consolidated, isolated development package inside the FOREX ENGINE PRO repository. It combines the earlier foundation, live dashboard adapter, position analysis, trade lifecycle reconstruction, exit assessment, and a tool-using central reasoning agent.

## Central agent

`agent/runtime.js` implements a bounded multi-step reasoning loop. The model may select from an explicit allowlist of non-executing tools. Most tools are read-only; `sync_live_experience` can write curated records only into the separate AI CORE memory tables. Tool calls and results are hashed into an agent-run trace; the final run is persisted. Tool rounds, number of calls per round, input size, and result size are bounded.

Available tools:
- `retrieve_memory` — read recent persisted AI CORE observations.
- `analyze_market` — descriptive market-data analysis; no forecast guarantee.
- `summarize_live_telemetry` — normalize the existing dashboard live-state shape.
- `analyze_position` — descriptive MFE/MAE and position data completeness.
- `reconstruct_trade_lifecycles` — correlate event history without guessing ambiguous identities.
- `assess_exit_context` — non-executable exit-context assessment.
- `assess_portfolio_risk` — evaluate supplied proposal/portfolio/policy facts.

There are deliberately no filesystem-editing, shell, Railway, OANDA, order-placement, position-modification, or deployment tools. The agent can reason and prepare recommendations; it cannot perform external actions.

## Integration status

- The package is not imported by `telemetry/server.js`.
- The root `package.json`, root start command, `index.js`, `telemetry/server.js`, existing database adapter, environment variables, and Railway configuration have not been changed.
- `createAICore({ db, policy })` creates AI CORE tables using the existing DB adapter interface. The new tables have integer surrogate IDs to remain compatible with the repository's PostgreSQL adapter behavior.
- `createRouter()` exposes `/agent/run` only if a host explicitly mounts the router. It requires `AI_CORE_INTERNAL_TOKEN`; a production mount still needs private network binding, rate limiting, request signing/replay protection, and deployment review.
- The live telemetry adapter accepts only the already-supplied dashboard `live` object. It does not fetch OANDA or the engine itself and is not broker-authoritative.

## Run tests

From this directory:

```bash
node --test tests/*.test.js
```

The current consolidated test suite includes unit tests for the original foundation and each merged component, agent tool-loop tests, allowlist rejection tests, memory tests, and a SQLite integration test.

## Required environment for model use

- `AI_BASE_URL` — OpenAI-compatible chat-completions base URL.
- `AI_API_KEY` — provider API key; never commit it.
- `AI_MODEL` — provider model identifier.
- `AI_CORE_INTERNAL_TOKEN` — required only if the API router is mounted.
- `AI_CORE_MODEL_TIMEOUT_MS` — optional, defaults to 20 seconds.
- `AI_CORE_MAX_TOOL_ROUNDS` — optional, defaults to 5 and is capped at 8.
- `AI_CORE_APPROVAL_TTL_SECONDS` — optional approval-request expiry.

No provider credentials are included. A live provider call has not been performed in this offline build.

## Safety and limits

- Model output and tool arguments are untrusted and validated at boundaries.
- All registered tools are explicitly allowlisted and non-executing. `sync_live_experience` writes only to AI CORE memory; it cannot modify FOREX ENGINE PRO data.
- Approval resolution records a human decision only; it does not execute an action.
- No action can be sent to OANDA from this package.
- Existing Live Engine protection remains authoritative and unchanged.
- Passing software tests is not evidence of trading edge or positive expectancy. That requires forward observation and separately verified real-trade outcomes.

## Read-only FOREX ENGINE PRO telemetry reader (v0.8)

The optional `createForexEngineReader(db)` adapter reads only the existing `events` table. It accepts a strict allowlist of trade lifecycle/exit telemetry event types, caps each read at 200 rows, projects only approved telemetry fields, and returns events in chronological order. It does not write to the engine database, alter its schema, call OANDA, or interact with orders.

To enable the agent tool in a host integration, construct the reader with the existing telemetry DB adapter and pass it to `createAICore({ db, engineReader })`. The tool remains unavailable when no reader is supplied. The current repository server has not yet mounted AI CORE or exposed an authenticated agent route; this package is an integration component, not a deployed service.


## Live experience ingestion (v0.9)

The `sync_live_experience` agent tool reads allowlisted `trade_open`, `trade_close`, and `trade_forensics` rows through the read-only engine reader in batches of up to 200 rows (up to five batches per sync). A persistent source-row cursor prevents the agent from repeatedly scanning the same window or skipping older events when more than 200 accumulate between syncs. It stores curated facts in the separate `ai_core_trade_experiences` table using the immutable source event row ID for deduplication. It never writes to the FOREX ENGINE PRO `events` table, calls OANDA, or changes Live execution. Realized close pips are stored separately from MFE/MAE and exit-efficiency metrics; missing values remain null. Retrieval is available through `retrieve_memory`.


## Realized trade performance analytics (v1.0)

The `analyze_trade_performance` tool summarizes persisted `trade_close` events using only the curated `realizedProfitPips` field sourced from actual close events. It reports net pips, expectancy, win rate, average win/loss, gross profit/loss, and profit factor where mathematically defined. It separately summarizes recorded exit-efficiency, retained-profit, and giveback observations only when those fields exist. Synthetic close events are excluded by default and can be included only by an explicit tool argument. Missing realized results are excluded and counted; MFE/MAE are never substituted for realized P/L.

Results are grouped by symbol on request. Samples below 30 closed trades are marked exploratory; this is a descriptive evidence label, not a statistical guarantee or proof of an edge. The analytics are read-only and cannot alter Live behavior.

## Trade learning observations (v1.1)

The `analyze_trade_patterns` read-only agent tool compares persisted, non-synthetic `trade_close` outcomes by symbol, session and side. It uses realized `profitPips` only; MFE/MAE remain separate descriptive context and are never substituted for realized results. Groups below the configurable minimum sample (default 20, allowed 5–100) are explicitly marked `INSUFFICIENT_PATTERN_SAMPLE`. Larger groups are still observational, not causal evidence or proof of future expectancy. The tool cannot change strategy parameters or place/modify orders.

### Trade experience correlation (v1.2)

`reconstruct_trade_experiences` joins open, forensic and close events only by stable `tradeId` or `signalId` plus symbol. Unlinked events remain unlinked; duplicate close groups are flagged. Pattern learning can recover side/session from linked events, while realized performance is sourced only from the actual `trade_close` result. MFE/MAE are context, not realized P/L.

## Central project intelligence (v1.3)

The project is intentionally organized around **one central AgentRuntime**, not a separate Project Manager agent, Shadow Lab, or another autonomous subsystem. Project inspection is an additional read-only tool selected by the same central agent when needed.

`inspect_engine_project` is available only when the host injects a `projectReader`. The included `createProjectReader({ readFile })` adapter restricts inspection to fixed file groups (`architecture`, `dependencies`, `telemetry`, `ai_core`), rejects arbitrary paths, limits individual files to 256 KiB and total reads to 768 KiB, and returns SHA-256 hashes with the source contents. It provides no shell, write, Git, Railway, deployment, or broker capability. The host must implement `readFile` with a repository-root-confined reader; path traversal prevention and symlink handling remain host responsibilities and must be verified before integration.

This is a capability for the central agent, not a new agent. The reader is not connected to the production repository or server in this package and therefore does not yet grant live repository access.

### Agent control plane

`integrations/host-adapter.js` provides an authenticated agent control-plane router
for administrative/project tasks. It is not a trading decision authority and is not
mounted by the production server in this architecture. Live decisions and broker
commands flow only through `integrations/central-live-runtime.js`.

### v1.6 host compatibility verification

The host adapter was checked against the actual FOREX ENGINE PRO database adapter contract (`exec`, `all`, `get`, `run`) and the existing `events` table shape. An integration test now creates a SQLite database with that schema, inserts representative `trade_open` / `trade_close` events, composes the single central `AgentRuntime`, ingests those events into AI CORE memory, verifies realized pips remain separate from MFE/MAE, and reads allowlisted project files. The HTTP router now loads Express lazily, so constructing and testing the core does not require an HTTP server; the production host already declares Express as a root dependency.

This is a local SQLite contract test, not a live Railway/PostgreSQL connection test.

## Mandatory central Live authority

`integrations/central-live-runtime.js` is the single decision/execution composition
used by the production `index.js` loop. The Live loop starts only after close recovery
and this runtime initialize successfully. It does not call the legacy `strategy()` or
`manageTrades()` functions and has no fallback decision engine. The `LiveExecutionHost`
owns OANDA credentials and execution; every command must originate from the AI Core
service, pass the durable command ledger, use a fresh broker snapshot, and pass the
independent account-risk/safety validator.

The old optional `/api/ai-core` observe/recommend host adapter is not the Live trading
authority and is no longer mounted by `telemetry/server.js`. See
`CENTRAL_LIVE_CONFIGURATION.md` for mandatory environment configuration and the
verified UTC-day-start NAV baseline requirement. Partial closes are deliberately
vetoed until their durable partial-close recovery lifecycle is implemented.

## Learning revision consolidation (v1.2)

`MemoryStore.createLearningRevision()` writes a deterministic, SHA-256-protected manifest of the current AI Core observation stream, grouped by observation kind, with counts, time bounds, entity counts and source-row watermarks. Revisions are immutable and idempotent by `revisionId`. The operation is transactional when the database adapter exposes transactions. It does not delete or rewrite source observations. Trade experiences, decisions, approvals, command ledger and close-recovery records are never part of its retention scope. Automatic pruning remains deliberately disabled until observation kinds have explicit retention classifications and a verified restore/rollback policy; consolidation by itself does not reclaim database space.
