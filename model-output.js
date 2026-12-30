"use strict";

const MODEL_OUTPUT_SCHEMA_VERSION = "1.0";

const ACTIONS = new Set([
  "NO_TRADE",
  "HOLD",
  "OPEN_POSITION",
  "CLOSE_POSITION",
  "PARTIAL_CLOSE",
  "MOVE_STOP_LOSS",
  "MOVE_TAKE_PROFIT",
  "REDUCE_RISK",
]);
const ALLOWED_KEYS = new Set([
  "action", "rationale", "confidence", "assumptions", "invalidationConditions",
  "riskPercent", "side", "units", "stopLoss", "takeProfit", "closeUnits",
]);

function number(value, field, { min = 0, optional = false } = {}) {
  if (optional && value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new Error(`invalid_model_${field}`);
  }
  return value;
}

function validateModelOutput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid_model_output_object");
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_KEYS.has(key)) throw new Error(`unknown_model_output_field:${key}`);
  }
  const action = typeof value.action === "string" ? value.action.toUpperCase() : "";
  if (!ACTIONS.has(action)) throw new Error("unsupported_action");
  if (typeof value.rationale !== "string" || !value.rationale.trim() || value.rationale.length > 2000) {
    throw new Error("invalid_model_rationale");
  }
  const confidence = number(value.confidence, "confidence", { min: 0 });
  if (confidence > 1) throw new Error("invalid_model_confidence");
  const result = {
    action,
    rationale: value.rationale.trim(),
    confidence,
    assumptions: Array.isArray(value.assumptions) ? value.assumptions.slice(0, 12).map(String) : [],
    invalidationConditions: Array.isArray(value.invalidationConditions) ? value.invalidationConditions.slice(0, 12).map(String) : [],
    riskPercent: number(value.riskPercent, "risk_percent", { optional: true }),
    side: value.side == null ? null : String(value.side).toUpperCase(),
    units: number(value.units, "units", { optional: true }),
    stopLoss: number(value.stopLoss, "stop_loss", { optional: true }),
    takeProfit: number(value.takeProfit, "take_profit", { optional: true }),
    closeUnits: number(value.closeUnits, "close_units", { optional: true }),
  };
  if (result.riskPercent != null && result.riskPercent > 100) throw new Error("invalid_model_risk_percent");
  if (action === "OPEN_POSITION") {
    if (!["BUY", "SELL"].includes(result.side)) throw new Error("model_open_side_required");
    if (!(result.units > 0) || !(result.stopLoss > 0) || !(result.takeProfit > 0)) {
      throw new Error("model_open_parameters_required");
    }
  }
  if (action === "PARTIAL_CLOSE" && !(result.closeUnits > 0)) throw new Error("model_close_units_required");
  if (action === "REDUCE_RISK" && !(result.closeUnits > 0)) throw new Error("model_reduce_risk_units_required");
  if (["CLOSE_POSITION", "PARTIAL_CLOSE", "MOVE_STOP_LOSS", "MOVE_TAKE_PROFIT", "REDUCE_RISK"].includes(action) && result.side != null) {
    throw new Error("model_position_action_must_not_override_side");
  }
  if (action !== "OPEN_POSITION" && result.riskPercent != null) {
    throw new Error("model_risk_percent_only_valid_for_open");
  }
  if (action !== "PARTIAL_CLOSE" && action !== "REDUCE_RISK" && result.closeUnits != null) {
    throw new Error("model_close_units_not_applicable");
  }
  if (action !== "MOVE_STOP_LOSS" && result.stopLoss != null && action !== "OPEN_POSITION") {
    throw new Error("model_stop_loss_not_applicable");
  }
  if (action !== "MOVE_TAKE_PROFIT" && result.takeProfit != null && action !== "OPEN_POSITION") {
    throw new Error("model_take_profit_not_applicable");
  }
  if (["NO_TRADE", "HOLD", "CLOSE_POSITION"].includes(action) && [result.units, result.stopLoss, result.takeProfit, result.closeUnits].some(v => v != null)) {
    throw new Error("model_unexpected_execution_parameters");
  }
  if (action === "MOVE_STOP_LOSS" && !(result.stopLoss > 0)) throw new Error("model_stop_loss_required");
  if (action === "MOVE_TAKE_PROFIT" && !(result.takeProfit > 0)) throw new Error("model_take_profit_required");
  return Object.freeze(result);
}

function parseModelOutput(content) {
  if (typeof content !== "string" || !content.trim()) throw new Error("ai_provider_non_json_analysis");
  let parsed;
  try { parsed = JSON.parse(content); } catch { throw new Error("ai_provider_invalid_json"); }
  return validateModelOutput(parsed);
}

module.exports = { MODEL_OUTPUT_SCHEMA_VERSION, validateModelOutput, parseModelOutput };
