# Safety boundary

The central agent can reason and call only the tools registered in `agent/tool-registry.js`. The allowlist contains analysis, retrieval, and one bounded internal-memory ingestion function. `sync_live_experience` writes curated records only to AI CORE memory tables; it never writes to the engine event store. Unknown tool names are rejected.

No tools exist for shell access, filesystem mutation, Git operations, Railway, OANDA, order placement, SL/TP modification, or position closure. `executionTriggered` is recorded as false. Approval records are not connected to any executor.

The router is not mounted by this patch. If a host mounts it, it must be protected by a high-entropy internal token and a private network boundary. Before production use, add rate limiting, request signing/replay protection, stricter authorization, and operational monitoring.

This agent's autonomy is in reasoning and tool selection, not execution. Every external operation remains outside its capability until a separate, reviewed implementation and explicit operation-specific human approval mechanism exists.
