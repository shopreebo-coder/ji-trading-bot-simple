# FOREX AI CORE — Single Central Agent Architecture

## Architectural rule

There is one reasoning runtime: `AgentRuntime`. It owns the model interaction loop, chooses allowlisted tools, receives tool results, and produces the consolidated response. Intelligence modules are libraries called by those tools; they are not independent agents and do not run competing decision loops.

## Shared capabilities

- Market and live-position observation
- Trade lifecycle reconstruction and realized-outcome analysis
- Exit and portfolio-risk assessment (advisory only)
- Persistent memory and live-experience ingestion
- Read-only project source/configuration inspection
- System diagnostics and integration readiness review

## Authority boundaries

The central agent may inspect and analyze. The package does not grant it authority to alter FOREX ENGINE PRO, change trading parameters, write repository files, push Git commits, modify Railway, call OANDA, or place/modify/cancel orders. Any future write/deploy capability must be a separately designed, explicitly approved operation with audit trail and rollback; it must not be introduced as an implicit side effect of an analysis tool.

## Execution model

The agent is request-driven. It is not a persistent background process merely because this package exists. A host application must mount and authenticate its API, inject the read-only engine and repository readers, configure the model provider, and provide durable AI CORE storage. Production integration remains a separate deployment task.
