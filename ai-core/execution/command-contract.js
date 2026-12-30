"use strict";

const crypto = require("node:crypto");

const COMMAND_API_VERSION = "1.0";

const ACTIONS = Object.freeze([
  "NO_TRADE", "OPEN", "HOLD", "MODIFY_SL", "MODIFY_TP", "PARTIAL_CLOSE", "CLOSE",
]);
const ALLOWED_COMMAND_KEYS = new Set([
  "apiVersion", "messageId", "decisionId", "correlationId", "createdAt", "expiresAt",
  "sourceSnapshotHash", "accountStateVersion", "action", "reasonCode", "symbol", "tradeId",
  "side", "units", "riskPercent", "stopLoss", "takeProfit", "closeUnits",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredString(value, field, max = 256) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new Error(`invalid_${field}`);
  }
  return value.trim();
}

function finiteNumber(value, field, { min = -Infinity, max = Infinity, optional = false } = {}) {
  if (optional && value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`invalid_${field}`);
  }
  return value;
}

/**
 * Validates a single AI CORE command before the execution layer can consider it.
 * This module deliberately does not call a broker or infer missing parameters.
 */
function validateCommand(input, nowMs = Date.now()) {
  if (!isPlainObject(input)) throw new Error("command_object_required");
  for (const key of Object.keys(input)) {
    if (!ALLOWED_COMMAND_KEYS.has(key)) throw new Error(`unknown_command_field:${key}`);
  }
  const action = requiredString(input.action, "action", 32).toUpperCase();
  if (!ACTIONS.includes(action)) throw new Error("unsupported_action");

  const apiVersion = requiredString(input.apiVersion, "api_version", 16);
  if (apiVersion !== COMMAND_API_VERSION) throw new Error("unsupported_api_version");

  const command = {
    apiVersion,
    messageId: requiredString(input.messageId, "message_id", 128),
    decisionId: requiredString(input.decisionId, "decision_id", 128),
    correlationId: requiredString(input.correlationId, "correlation_id", 128),
    createdAt: requiredString(input.createdAt, "created_at", 64),
    expiresAt: requiredString(input.expiresAt, "expires_at", 64),
    sourceSnapshotHash: requiredString(input.sourceSnapshotHash, "source_snapshot_hash", 128),
    accountStateVersion: requiredString(input.accountStateVersion, "account_state_version", 128),
    action,
    reasonCode: requiredString(input.reasonCode, "reason_code", 128),
    symbol: input.symbol == null ? null : requiredString(input.symbol, "symbol", 32),
    tradeId: input.tradeId == null ? null : requiredString(String(input.tradeId), "trade_id", 128),
    side: input.side == null ? null : requiredString(input.side, "side", 8).toUpperCase(),
    units: finiteNumber(input.units, "units", { min: 0, optional: true }),
    riskPercent: finiteNumber(input.riskPercent, "risk_percent", { min: 0, optional: true }),
    stopLoss: finiteNumber(input.stopLoss, "stop_loss", { min: 0, optional: true }),
    takeProfit: finiteNumber(input.takeProfit, "take_profit", { min: 0, optional: true }),
    closeUnits: finiteNumber(input.closeUnits, "close_units", { min: 0, optional: true }),
  };

  const created = Date.parse(command.createdAt);
  const expires = Date.parse(command.expiresAt);
  if (!Number.isFinite(created) || !Number.isFinite(expires)) throw new Error("invalid_command_timestamp");
  if (expires <= nowMs) throw new Error("command_expired");
  if (created > nowMs + 5_000) throw new Error("command_created_in_future");
  if (expires <= created || expires - created > 60_000) throw new Error("invalid_command_ttl");

  if (action === "NO_TRADE" || action === "HOLD") {
    if (command.units != null || command.riskPercent != null || command.stopLoss != null || command.takeProfit != null || command.closeUnits != null) {
      throw new Error("non_execution_command_has_execution_parameters");
    }
  }
  if (action === "OPEN") {
    if (!command.symbol || !["BUY", "SELL"].includes(command.side)) throw new Error("open_command_market_fields_required");
    if (!(command.units > 0) || !(command.stopLoss > 0) || !(command.takeProfit > 0) || !(command.riskPercent > 0)) {
      throw new Error("open_command_protection_size_and_risk_required");
    }
  }
  if (["MODIFY_SL", "MODIFY_TP", "PARTIAL_CLOSE", "CLOSE"].includes(action) && !command.tradeId) {
    throw new Error("position_command_trade_id_required");
  }
  if (action === "MODIFY_SL" && !(command.stopLoss > 0)) throw new Error("stop_loss_required");
  if (action === "MODIFY_TP" && !(command.takeProfit > 0)) throw new Error("take_profit_required");
  if (action === "PARTIAL_CLOSE" && !(command.closeUnits > 0)) throw new Error("close_units_required");
  if (action !== "OPEN" && command.riskPercent != null) throw new Error("risk_percent_only_for_open");
  if (action !== "PARTIAL_CLOSE" && command.closeUnits != null) throw new Error("close_units_not_applicable");
  if (action !== "MODIFY_SL" && action !== "OPEN" && command.stopLoss != null) throw new Error("stop_loss_not_applicable");
  if (action !== "MODIFY_TP" && action !== "OPEN" && command.takeProfit != null) throw new Error("take_profit_not_applicable");

  return Object.freeze(command);
}

function commandFingerprint(command) {
  return crypto.createHash("sha256").update(JSON.stringify(command)).digest("hex");
}

class CommandLedger {
  constructor({ ttlMs = 10 * 60_000 } = {}) {
    this.ttlMs = ttlMs;
    this.entries = new Map();
  }

  claim(command, nowMs = Date.now()) {
    for (const [id, item] of this.entries) if (item.expiresAt <= nowMs) this.entries.delete(id);
    const fingerprint = commandFingerprint(command);
    const existing = this.entries.get(command.messageId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error("message_id_reused_with_different_command");
      return { claimed: false, status: existing.status, fingerprint };
    }
    this.entries.set(command.messageId, {
      fingerprint,
      status: "CLAIMED",
      expiresAt: nowMs + this.ttlMs,
    });
    return { claimed: true, status: "CLAIMED", fingerprint };
  }

  mark(messageId, status) {
    const item = this.entries.get(messageId);
    if (!item) throw new Error("command_not_claimed");
    item.status = requiredString(status, "status", 32).toUpperCase();
    return item.status;
  }
}

module.exports = { ACTIONS, ALLOWED_COMMAND_KEYS, COMMAND_API_VERSION, validateCommand, commandFingerprint, CommandLedger };
