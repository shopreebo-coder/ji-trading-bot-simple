# Consolidation report — v0.9

## Source packages consolidated

- Foundation v1: service, model gateway, decision validation, risk check, approval record, DB memory, authenticated router.
- Live Connector v3: read-only parser for the existing `/api/live` dashboard state.
- Position Intelligence v4: trade-open/close normalization, signalId-first matching, position MFE/MAE analysis.
- Trade Lifecycle v5: event chronology and lifecycle reconstruction.
- Exit Intelligence v6: descriptive exit-context assessment and paired-outcome evaluation.

## Central-agent addition

A bounded tool-using agent runtime now lets the model select from a fixed read-only tool allowlist, perform multi-step analysis, retrieve recent AI CORE memory, and persist a trace containing hashes of tool arguments and outputs. It does not receive shell, filesystem, deployment, broker, or execution capabilities.

## Integration boundary

Only `ai-core/` is added to this development copy. No production files were changed. Specifically unchanged: root package/start scripts, `index.js`, `telemetry/server.js`, OANDA paths, current entry/exit/risk logic, and Railway settings.

## Verification

Run `node --test ai-core/tests/*.test.js` from repository root. The current consolidated suite passes 53 tests. Tests include a SQLite-backed memory integration check. PostgreSQL connectivity, provider API behavior, production server mounting, and real OANDA/market-data integration remain unverified.

## Known remaining work

1. Add source-verified read-only event and account/position retrieval service; current adapters process caller-supplied data only.
2. Add provider-specific compatibility testing and token/cost budgets.
3. Add memory summarization/retention and explicit provenance/evidence links.
4. Add project-repository analysis tools behind a sandboxed, read-only interface before any code-writing capability.
5. Add integration tests against a separate PostgreSQL database.
6. Review authentication, rate limits, private routing, and operational monitoring before mounting the router.
7. Design an immutable, payload-bound human approval workflow before any future execution integration. This package has no execution adapter.

## v0.8 telemetry-reader addition

Added `integrations/forex-engine-reader.js` and the allowlisted `read_forex_engine_events` agent tool. It reads existing `events` rows using parameterized SQL, permits only trade/position/exit telemetry types, limits reads to 200 rows, projects an explicit field allowlist (excluding secrets and arbitrary payload keys), and returns chronological rows. `createAICore` accepts an optional `engineReader`; without it the tool fails closed. No production server, bot, database schema, broker, or Railway configuration was changed.

Repository-source verification confirmed that the engine emits `trade_open` after successful `placeTrade` and `trade_close` with realized `profitPips`, `outcome`, MFE/MAE, duration, exit efficiency, MFE snapshots, and profit-giveback telemetry. The uploaded SQLite database itself contains only nine technical/test events and no `trade_open`/`trade_close` rows, so it cannot provide empirical trading-learning evidence.


## v0.9 persistent live-experience memory

Added `integrations/live-experience-ingestor.js` and the bounded `sync_live_experience` agent tool. It reads actual FOREX ENGINE PRO event rows via the v0.8 read-only adapter and stores a curated, deduplicated record in a separate AI CORE table. A persistent numeric source-row cursor reads oldest-unseen events in bounded batches (up to 200 rows per batch, five batches per sync), so the sync does not permanently skip older events if the source accumulates more than one batch between runs. The agent can retrieve these records with `retrieve_memory`.

Normalization keeps realized `trade_close.profitPips` separate from `trade_forensics.pips`, MFE, MAE, exit efficiency, and profit giveback. Missing values remain null; MFE/MAE are never substituted for realized P/L. The only persistent writes are to new `ai_core_*` tables. The source `events` table, production engine, OANDA, and Railway remain untouched.

The source ZIP's SQLite database was queried against the reader's SQL contract: the schema matches, but it contains no `trade_open`, `trade_close`, or `trade_forensics` rows. Thus no actual trading experience could be ingested from that snapshot. Live learning starts only after the package is mounted against the current persistent engine database and real trade events are available.


## v1.0 — realized trade performance analytics

Added a read-only `analyze_trade_performance` tool over persisted AI CORE trade experiences. It calculates descriptive performance metrics exclusively from actual `trade_close` realized pips, excludes synthetic closes by default, tracks missing realized results, and keeps MFE/MAE separate. Optional per-symbol grouping is supported. Small samples are explicitly labeled exploratory. No Live Engine or broker execution interfaces were added.

## v1.2 — korelacja doświadczeń transakcyjnych

- Dodano `trade-experience.js`, który łączy `trade_open`, `trade_forensics` i `trade_close` po stabilnym `tradeId`, a w jego braku po `signalId` i symbolu.
- Zdarzenia bez identyfikatora nie są dopasowywane heurystycznie; zamknięcie może być raportowane osobno z kierunkiem `UNKNOWN`.
- Grupy z wieloma zamknięciami dla jednego identyfikatora są oznaczane jako niejednoznaczne.
- `trade-learning` korzysta z odtworzonych doświadczeń, odzyskuje BUY/SELL i sesję z powiązanych zdarzeń, ale wynik finansowy bierze wyłącznie z `trade_close.realizedProfitPips`.
- MFE/MAE pozostają kontekstem przebiegu pozycji, nigdy zastępstwem wyniku zrealizowanego.
- Dodano narzędzie agenta `reconstruct_trade_experiences`.
- Rozszerzono projekcję źródłową o aliasy identyfikatorów transakcji.
- Testy: 65/65 zaliczonych. Testy jednostkowe; bez integracji z aktywną bazą Railway/OANDA.

## v1.3 — single-agent project inspection

Added `inspect_engine_project` as a tool of the existing central AgentRuntime. It is not a separate Project Manager agent or Shadow subsystem. The adapter exposes only fixed file groups and enforces byte limits and SHA-256 source fingerprints. It is opt-in through host injection and is not connected to production. Host integration must confine reads to the repository root and prevent symlink/path traversal. No source editing, shell, Git, Railway, deployment, OANDA, or order execution capability was added.

## v1.4 — host integration composition (opt-in)

- Added `integrations/host-adapter.js` as the single composition point between the central agent and the existing FOREX ENGINE PRO host.
- The host adapter reuses the engine's existing `db.all()` interface for allowlisted event reads and supplies a bounded repository reader rooted at the repository directory.
- Repository access rejects paths outside the allowlist, symlink targets, and non-regular files; existing per-file and aggregate byte limits remain active.
- Router mounting is disabled unless `AI_CORE_ENABLED=on`; the router still requires `AI_CORE_INTERNAL_TOKEN`.
- Updated telemetry project inspection paths to the actual `telemetry/index.js` and `telemetry/db-adapter.js` files found in the supplied source archive.
- Added host-adapter tests. Full suite: 71/71 passing.
- This is a tested integration seam, not a production deployment. `telemetry/server.js`, `index.js`, Live execution logic, Railway settings, and OANDA settings remain unchanged. Rate limiting, replay protection, private routing, PostgreSQL live verification, and startup-order review remain required before production mounting.

## v1.5 API boundary hardening

- Increased JSON body limit protection from 128 KB to 32 KB.
- Requires an internal bearer token of at least 32 bytes and compares it using timing-safe equality.
- Added per-IP in-memory request rate limiting and bounded request-ID replay detection for mutating POST requests.
- Requires a valid `X-Request-Id` on POST requests and rejects duplicate IDs during the replay window.
- Validates agent task length and approval boolean shape.
- This is a single-process protection layer, not a substitute for private networking, a reverse-proxy/WAF, persistent distributed rate limiting, or deployment-level monitoring. It remains disabled until the host explicitly mounts the router.


## v1.6 host contract verification

- Compared `integrations/host-adapter.js` requirements with the real `telemetry/db-adapter.js`: both expose asynchronous `exec`, `all`, `get`, and `run`; the engine event table matches the reader query.
- Added `real-host-contract.test.js`, using Node's SQLite engine with the production adapter's method contract and the production `events` schema. It verifies event ingestion, dedup-capable AI CORE persistence, realized close pips vs MFE/MAE separation, project-file allowlisting, and composition of one central `AgentRuntime`.
- Changed Express loading to occur only when `createRouter()` is called. This keeps non-HTTP core composition independent of Express while preserving the existing HTTP router.
- Full suite: 72/72 passing.
- Not verified: live PostgreSQL connection/migrations, Express HTTP endpoint behavior in a deployed host, Railway runtime/persistence, OANDA market/position feed, or production deployment. Root Live Bot files remain unchanged.
