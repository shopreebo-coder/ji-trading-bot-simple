"use strict";

const { randomUUID } = require("node:crypto");
const { validateCommand } = require("./command-contract");

const ACTION_MAP = Object.freeze({
  NO_TRADE: "NO_TRADE",
  HOLD: "HOLD",
  OPEN_POSITION: "OPEN",
  CLOSE_POSITION: "CLOSE",
  PARTIAL_CLOSE: "PARTIAL_CLOSE",
  MOVE_STOP_LOSS: "MODIFY_SL",
  MOVE_TAKE_PROFIT: "MODIFY_TP",
  REDUCE_RISK: "PARTIAL_CLOSE",
});

/**
 * Converts a completed AI CORE decision into the strict execution envelope.
 * It never repairs missing fields and never calls a broker. Risk-policy vetoes
 * return a blocked result rather than creating an executable command.
 */
function createDecisionCommand(decision, {
  accountStateVersion,
  correlationId = randomUUID(),
  nowMs = Date.now(),
  ttlMs = 15_000,
} = {}) {
  if (!decision || typeof decision !== "object" || Array.isArray(decision)) {
    throw new Error("decision_object_required");
  }
  // Only the centrally composed Live runtime may mark a decision executable.
  // A model recommendation without the explicit AI_CORE execution policy and
  // a clean risk assessment must never become a broker command.
  if (decision.executable !== true || decision.requiresHumanApproval === true) {
    return {
      blocked: true,
      reason: "ai_core_decision_not_authorized_for_execution",
      reasons: ["decision_executable_flag_not_true_or_human_approval_required"],
      command: null,
    };
  }
  if (!decision.risk || decision.risk.allowedForApproval !== true) {
    return {
      blocked: true,
      reason: "risk_policy_veto",
      reasons: Array.isArray(decision.risk?.reasons) ? decision.risk.reasons : ["risk_policy_unavailable"],
      command: null,
    };
  }
  if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 60_000) throw new Error("invalid_command_ttl");
  if (typeof accountStateVersion !== "string" || !accountStateVersion.trim()) {
    throw new Error("account_state_version_required");
  }
  if (!Object.prototype.hasOwnProperty.call(ACTION_MAP, decision.action)) throw new Error("unsupported_action");
  const intent = decision.executionIntent;
  if (!intent || typeof intent !== "object") throw new Error("execution_intent_required");
  const createdAt = new Date(nowMs).toISOString();
  const raw = {
    apiVersion: "1.0",
    messageId: randomUUID(),
    decisionId: String(decision.decisionId || ""),
    correlationId: String(correlationId),
    createdAt,
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
    sourceSnapshotHash: String(decision.sourceSnapshotHash || ""),
    accountStateVersion: accountStateVersion.trim(),
    action: ACTION_MAP[decision.action] || "",
    reasonCode: String(decision.rationale || decision.action || "ai_core_decision").slice(0, 128),
    symbol: intent.symbol || null,
    tradeId: intent.tradeId || null,
    side: intent.side || null,
    units: intent.units ?? null,
    riskPercent: decision.action === "OPEN_POSITION" ? (decision.riskPercent ?? null) : null,
    stopLoss: intent.stopLoss ?? null,
    takeProfit: intent.takeProfit ?? null,
    closeUnits: intent.closeUnits ?? null,
  };
  return { blocked: false, command: validateCommand(raw, nowMs) };
}

module.exports = { createDecisionCommand, ACTION_MAP };
