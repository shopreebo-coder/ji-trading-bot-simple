"use strict";
const { ACTIONS } = require("./constants");
const { stableHash, requireString, isObject } = require("./validation");
const { assessRisk } = require("../intelligence/risk-intelligence");

const ACTION_TO_COMMAND = Object.freeze({
  NO_TRADE: "NO_TRADE",
  HOLD: "HOLD",
  OPEN_POSITION: "OPEN",
  CLOSE_POSITION: "CLOSE",
  PARTIAL_CLOSE: "PARTIAL_CLOSE",
  MOVE_STOP_LOSS: "MODIFY_SL",
  MOVE_TAKE_PROFIT: "MODIFY_TP",
  REDUCE_RISK: "PARTIAL_CLOSE",
});

function optionalPositive(value, field) {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error(`invalid_decision_${field}`);
  return value;
}

function buildDecision({ analysis, market, position = null, portfolio = {}, policy = {}, knowledge = { available: false, artifacts: [] } }) {
  if (!isObject(analysis)) throw new Error("invalid_analysis");
  const action = String(analysis.action || "HOLD").toUpperCase();
  if (!ACTIONS.includes(action)) throw new Error("unsupported_action");
  const rationale = requireString(analysis.rationale || "No rationale supplied", "rationale", 2000);
  const riskPercent = analysis.riskPercent == null ? null : optionalPositive(analysis.riskPercent, "risk_percent");
  const units = optionalPositive(analysis.units, "units");
  const stopLoss = optionalPositive(analysis.stopLoss, "stop_loss");
  const takeProfit = optionalPositive(analysis.takeProfit, "take_profit");
  const closeUnits = optionalPositive(analysis.closeUnits, "close_units");
  const side = analysis.side == null ? null : String(analysis.side).toUpperCase();

  if (action === "OPEN_POSITION") {
    if (!["BUY", "SELL"].includes(side)) throw new Error("decision_open_side_required");
    if (!(units > 0) || !(stopLoss > 0) || !(takeProfit > 0) || !(riskPercent > 0)) throw new Error("decision_open_parameters_required");
  }
  if (["CLOSE_POSITION", "PARTIAL_CLOSE", "MOVE_STOP_LOSS", "MOVE_TAKE_PROFIT", "REDUCE_RISK"].includes(action) && !position?.tradeId) {
    throw new Error("decision_position_required");
  }
  if (["PARTIAL_CLOSE", "REDUCE_RISK"].includes(action) && !(closeUnits > 0)) throw new Error("decision_close_units_required");
  if (action === "MOVE_STOP_LOSS" && !(stopLoss > 0)) throw new Error("decision_stop_loss_required");
  if (action === "MOVE_TAKE_PROFIT" && !(takeProfit > 0)) throw new Error("decision_take_profit_required");

  if (["CLOSE_POSITION", "PARTIAL_CLOSE", "MOVE_STOP_LOSS", "MOVE_TAKE_PROFIT", "REDUCE_RISK"].includes(action)) {
    if (!position || position.symbol !== market.symbol) throw new Error("decision_position_market_mismatch");
  }
  if (action !== "OPEN_POSITION" && riskPercent != null) throw new Error("decision_risk_percent_only_for_open");
  const proposal = { action, rationale, riskPercent, tradeId: position?.tradeId || null, symbol: market.symbol };
  const risk = assessRisk({ proposal, portfolio, policy });
  // Cold-start is a supported operating state. Knowledge is advisory evidence,
  // never a prerequisite for the first AI Core decision. Broker/account facts,
  // command validation and the independent risk policy remain mandatory.

  const createdAt = new Date().toISOString();
  const executionIntent = {
    action: ACTION_TO_COMMAND[action], symbol: market.symbol, tradeId: position?.tradeId || null,
    side, units, stopLoss, takeProfit, closeUnits,
  };
  return {
    decisionId: stableHash({ proposal, market, createdAt }), createdAt, action, commandAction: ACTION_TO_COMMAND[action],
    rationale,
    confidence: typeof analysis.confidence === "number" && Number.isFinite(analysis.confidence) ? Math.max(0, Math.min(1, analysis.confidence)) : null,
    assumptions: Array.isArray(analysis.assumptions) ? analysis.assumptions.slice(0, 12) : [],
    invalidationConditions: Array.isArray(analysis.invalidationConditions) ? analysis.invalidationConditions.slice(0, 12) : [],
    executionIntent, riskPercent, risk, requiresHumanApproval: !(policy.executionAuthority === "AI_CORE" && policy.executionEnabled === true && risk.allowedForApproval === true),
    executable: policy.executionAuthority === "AI_CORE" && policy.executionEnabled === true && risk.allowedForApproval === true,
    sourceSnapshotHash: stableHash(market),
  };
}
module.exports = { buildDecision, ACTION_TO_COMMAND };
