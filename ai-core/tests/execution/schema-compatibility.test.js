"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { MODEL_OUTPUT_SCHEMA_VERSION, validateModelOutput } = require("../../core/model-output");
const { COMMAND_API_VERSION, validateCommand } = require("../../execution/command-contract");
const { createDecisionCommand } = require("../../execution/decision-command");

const now = Date.parse("2026-12-08T12:00:00.000Z");
const validModel = Object.freeze({
  action: "OPEN_POSITION", rationale: "qualified setup", confidence: 0.8,
  riskPercent: 0.5, side: "BUY", units: 1000, stopLoss: 1.09, takeProfit: 1.12,
});
const decision = Object.freeze({
  ...validModel, executable: true, requiresHumanApproval: false, decisionId: "decision-1", sourceSnapshotHash: "snapshot-1",
  risk: { allowedForApproval: true },
  executionIntent: { symbol: "EUR_USD", side: "BUY", units: 1000, stopLoss: 1.09, takeProfit: 1.12 },
});

test("model and command contracts expose explicit, independent schema versions", () => {
  assert.equal(MODEL_OUTPUT_SCHEMA_VERSION, "1.0");
  assert.equal(COMMAND_API_VERSION, "1.0");
  assert.notStrictEqual(MODEL_OUTPUT_SCHEMA_VERSION, undefined);
  assert.notStrictEqual(COMMAND_API_VERSION, undefined);
});

test("current model schema converts to current execution command schema", () => {
  const parsed = validateModelOutput(validModel);
  const result = createDecisionCommand({ ...decision, ...parsed }, {
    accountStateVersion: "account-v1", nowMs: now,
  });
  assert.equal(result.blocked, false);
  assert.equal(result.command.apiVersion, COMMAND_API_VERSION);
  assert.equal(result.command.action, "OPEN");
  assert.equal(validateCommand(result.command, now).messageId, result.command.messageId);
});

test("model schema rejects unknown or command-only fields instead of forward-interpreting them", () => {
  assert.throws(() => validateModelOutput({ ...validModel, apiVersion: "2.0" }), /unknown_model_output_field:apiVersion/);
  assert.throws(() => validateModelOutput({ ...validModel, accountStateVersion: "account-v2" }), /unknown_model_output_field:accountStateVersion/);
});

test("command schema rejects unsupported versions and unknown future fields", () => {
  const result = createDecisionCommand(decision, { accountStateVersion: "account-v1", nowMs: now });
  assert.equal(result.command.apiVersion, "1.0");
  assert.throws(() => validateCommand({ ...result.command, apiVersion: "2.0" }, now), /unsupported_api_version/);
  assert.throws(() => validateCommand({ ...result.command, decisionSchemaVersion: "2.0" }, now), /unknown_command_field:decisionSchemaVersion/);
});
