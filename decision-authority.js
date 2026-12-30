"use strict";

const { COMMAND_API_VERSION, validateCommand } = require("../execution/command-contract");
const crypto = require("node:crypto");

function stableId(prefix, parts) {
  return prefix + "_" + crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

/** Sole AI CORE decision path. It has no legacy-strategy fallback. */
function createDecisionAuthority({ service, snapshotProvider, dispatcher, symbols, timeframe = "M5", commandTtlMs = 20_000, clock = () => Date.now() }) {
  if (!service || typeof service.decide !== "function" || typeof service.observeMarket !== "function") throw new TypeError("ai_core_service_required");
  if (!snapshotProvider || typeof snapshotProvider.getMarketSnapshot !== "function" || typeof snapshotProvider.getCurrentState !== "function") throw new TypeError("verified_snapshot_provider_required");
  if (!dispatcher || typeof dispatcher.dispatch !== "function") throw new TypeError("command_dispatcher_required");
  if (!Array.isArray(symbols) || !symbols.length || symbols.some(s => typeof s !== "string" || !s.trim())) throw new TypeError("authority_symbols_required");
  if (!Number.isInteger(commandTtlMs) || commandTtlMs < 1000 || commandTtlMs > 60000) throw new TypeError("invalid_command_ttl");
  const configuredSymbols = [...new Set(symbols.map(s => s.trim()))];

  function toCommand(decision, position, market, state, snapshot) {
    const intent = decision?.executionIntent;
    if (!decision || !intent || typeof decision.decisionId !== "string") throw new Error("ai_core_decision_contract_invalid");
    const now = clock();
    const command = {
      apiVersion: COMMAND_API_VERSION,
      messageId: stableId("msg", [decision.decisionId, state.accountStateVersion, intent.action, position?.tradeId || null]),
      decisionId: decision.decisionId,
      correlationId: stableId("corr", [snapshot.sourceSnapshotHash, state.accountStateVersion]),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + commandTtlMs).toISOString(),
      sourceSnapshotHash: snapshot.sourceSnapshotHash,
      accountStateVersion: state.accountStateVersion,
      action: intent.action,
      reasonCode: String(decision.rationale || decision.action || "AI_CORE_DECISION").slice(0, 128),
      symbol: intent.symbol || market.symbol,
      ...(intent.tradeId ? { tradeId: String(intent.tradeId) } : {}),
      ...(intent.side ? { side: intent.side } : {}),
      ...(intent.units == null ? {} : { units: intent.units }),
      ...(decision.riskPercent == null ? {} : { riskPercent: decision.riskPercent }),
      ...(intent.stopLoss == null ? {} : { stopLoss: intent.stopLoss }),
      ...(intent.takeProfit == null ? {} : { takeProfit: intent.takeProfit }),
      ...(intent.closeUnits == null ? {} : { closeUnits: intent.closeUnits }),
    };
    return validateCommand(command, now);
  }

  async function evaluateSymbol(symbol) {
    const snapshot = await snapshotProvider.getMarketSnapshot(symbol, timeframe);
    if (!snapshot?.market || typeof snapshot.sourceSnapshotHash !== "string" || !snapshot.sourceSnapshotHash) throw new Error("market_snapshot_invalid");
    await service.observeMarket(snapshot.market);
    const state = await snapshotProvider.getCurrentState({ symbol, sourceSnapshotHash: snapshot.sourceSnapshotHash });
    if (!state || state.available !== true || !state.accountState || !Array.isArray(state.accountState.positions) || typeof state.accountStateVersion !== "string" || !state.accountStateVersion) throw new Error(state?.reason || "verified_account_state_unavailable");
    const matching = state.accountState.positions.filter(p => p.symbol === symbol);
    const targets = matching.length ? matching : [null];
    const outcomes = [];
    for (const position of targets) {
      const portfolio = {
        balance: state.accountState.balance,
        marginUsed: state.accountState.marginUsed,
        currency: state.accountState.currency,
        openPositions: state.accountState.positions.length,
        positions: state.accountState.positions,
        accountStateVersion: state.accountStateVersion,
        observedAt: state.accountState.observedAt,
      };
      const decision = await service.decide({ market: snapshot.market, position, portfolio });
      const command = toCommand(decision, position, snapshot.market, state, snapshot);
      const result = await dispatcher.dispatch(command);
      outcomes.push({ decisionId: decision.decisionId, action: command.action, result });
    }
    return { symbol, sourceSnapshotHash: snapshot.sourceSnapshotHash, accountStateVersion: state.accountStateVersion, outcomes, evaluatedAt: new Date(clock()).toISOString() };
  }

  return {
    mode: "AI_CORE_SOLE_DECISION_AUTHORITY",
    async runOnce() {
      const results = [];
      for (const symbol of configuredSymbols) {
        try { results.push({ status: "PROCESSED", ...(await evaluateSymbol(symbol)) }); }
        catch (error) { results.push({ status: "BLOCKED", symbol, reason: String(error?.message || error), evaluatedAt: new Date(clock()).toISOString() }); }
      }
      return { mode: "AI_CORE_SOLE_DECISION_AUTHORITY", results };
    },
  };
}

module.exports = { createDecisionAuthority };
