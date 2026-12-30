"use strict";

/**
 * Mandatory AI CORE authority boundary for the Live loop.
 * It accepts only trusted broker snapshots and dispatches only commands created
 * by the central AI CORE service. It never falls back to legacy signals.
 */
function createLiveAIAuthority({
  service,
  dispatcher,
  getDecisionSnapshot,
  getPortfolioPolicy,
  clock = () => Date.now(),
  ttlMs = 15_000,
  maxMarketSnapshotAgeMs = 15_000,
}) {
  if (!service || typeof service.decideCommand !== "function") throw new TypeError("ai_core_decision_service_required");
  if (!dispatcher || typeof dispatcher.dispatch !== "function") throw new TypeError("live_command_dispatcher_required");
  if (typeof getDecisionSnapshot !== "function") throw new TypeError("live_decision_snapshot_provider_required");
  if (typeof getPortfolioPolicy !== "function") throw new TypeError("live_portfolio_policy_provider_required");
  if (!Number.isInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 60_000) throw new Error("invalid_ai_core_command_ttl");
  if (!Number.isInteger(maxMarketSnapshotAgeMs) || maxMarketSnapshotAgeMs < 0) throw new Error("invalid_ai_core_market_freshness_limit");

  let inFlight = false;
  return Object.freeze({
    authority: "AI_CORE",
    async decideAndDispatch({ symbol, tradeId, correlationId } = {}) {
      if (inFlight) return { status: "BLOCKED", reason: "ai_core_decision_already_in_flight", authority: "AI_CORE" };
      inFlight = true;
      try {
        const snapshot = await getDecisionSnapshot({ symbol, tradeId });
        if (!snapshot || snapshot.available !== true || !snapshot.market || !snapshot.accountState ||
            typeof snapshot.accountStateVersion !== "string" || !snapshot.accountStateVersion.trim() ||
            snapshot.accountState.accountStateVersion !== snapshot.accountStateVersion) {
          return { status: "BLOCKED", reason: "ai_core_decision_snapshot_unavailable_or_unbound", authority: "AI_CORE" };
        }
        const marketObservedAt = Date.parse(snapshot.market.observedAt || "");
        const marketAgeMs = clock() - marketObservedAt;
        if (!Number.isFinite(marketObservedAt) || marketAgeMs > maxMarketSnapshotAgeMs || marketAgeMs < -5_000 ||
            (symbol && snapshot.market.symbol !== symbol)) {
          return { status: "BLOCKED", reason: "ai_core_market_snapshot_stale_invalid_or_mismatched", authority: "AI_CORE" };
        }
        const accountObservedAt = Date.parse(snapshot.accountState.observedAt || "");
        const accountAgeMs = clock() - accountObservedAt;
        if (!Number.isFinite(accountObservedAt) || accountAgeMs > maxMarketSnapshotAgeMs || accountAgeMs < -5_000) {
          return { status: "BLOCKED", reason: "ai_core_account_snapshot_stale_or_invalid", authority: "AI_CORE" };
        }
        const policy = await getPortfolioPolicy({ snapshot });
        if (!policy || typeof policy !== "object" || policy.available === false) {
          return { status: "BLOCKED", reason: "ai_core_portfolio_policy_unavailable", authority: "AI_CORE" };
        }
        const result = await service.decideCommand({
          market: snapshot.market,
          position: snapshot.position || null,
          portfolio: snapshot.portfolio || { positions: snapshot.accountState.positions, balance: snapshot.accountState.balance, marginUsed: snapshot.accountState.marginUsed, currency: snapshot.accountState.currency, accountStateVersion: snapshot.accountStateVersion },
          accountStateVersion: snapshot.accountStateVersion,
          correlationId,
          nowMs: clock(),
          ttlMs,
        });
        if (!result || result.blocked === true || !result.command) {
          return {
            status: "BLOCKED",
            reason: result?.reason || "ai_core_decision_did_not_produce_command",
            details: result?.reasons || [],
            authority: "AI_CORE",
          };
        }
        const dispatch = await dispatcher.dispatch(result.command);
        return { status: dispatch?.status || "UNKNOWN", decisionId: result.decision?.decisionId || null, dispatch, authority: "AI_CORE" };
      } catch (error) {
        return {
          status: "BLOCKED",
          reason: String(error?.message || error || "ai_core_authority_error"),
          authority: "AI_CORE",
        };
      } finally {
        inFlight = false;
      }
    },
  });
}

module.exports = { createLiveAIAuthority };
