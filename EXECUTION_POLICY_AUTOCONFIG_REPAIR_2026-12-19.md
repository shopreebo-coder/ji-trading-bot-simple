# Execution policy auto-configuration repair — 2026-12-19

## Scope
Removed the manually maintained `AI_CORE_EXECUTION_POLICY_JSON` requirement.
The Live-owned OANDA broker gateway now fetches account instrument metadata and
constructs the per-symbol precision, pip-distance floor, minimum units and unit
step maps at startup. Missing or non-tradeable instruments fail closed.

Scalar safety caps are explicit in code and documented: daily loss 2%, drawdown
5%, gross exposure 100%; open/daily trade caps and proposed risk limit use the
existing `MAX_OPEN_TRADES`, `MAX_DAILY_TRADES`, and `RISK_PERCENT` environment
variables. The separate verified UTC-day-start equity baseline requirement is
unchanged and intentionally remains the final outstanding configuration item.

The one-pip stop-distance check is an internal validation floor derived from
OANDA `pipLocation`, not a claim about OANDA's universal broker minimum stop
order distance. OANDA remains the final authority on order acceptance.

No broker orders were sent. No GitHub or Railway deployment was performed.
