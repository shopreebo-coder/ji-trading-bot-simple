"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDecisionCommand } = require("../../execution/decision-command");

const base = {
  decisionId: "decision-1",
  executable: true,
  requiresHumanApproval: false,
  action: "OPEN_POSITION",
  rationale: "valid setup",
  sourceSnapshotHash: "market-hash-1",
  riskPercent: 0.5,
  risk: { allowedForApproval: true, reasons: [] },
  executionIntent: { symbol: "EUR_USD", side: "BUY", units: 1000, stopLoss: 1.07, takeProfit: 1.09 },
};

test("creates a validated short-lived OPEN command from AI CORE decision", () => {
  const now = 1_800_000_000_000;
  const result = createDecisionCommand(base, { accountStateVersion: "acct-v7", nowMs: now, correlationId: "cycle-1" });
  assert.equal(result.blocked, false);
  assert.equal(result.command.action, "OPEN");
  assert.equal(result.command.units, 1000);
  assert.equal(result.command.accountStateVersion, "acct-v7");
  assert.equal(Date.parse(result.command.expiresAt) - now, 15_000);
});

test("risk veto produces no execution command", () => {
  const result = createDecisionCommand({ ...base, risk: { allowedForApproval: false, reasons: ["open_position_limit_exceeded"] } }, { accountStateVersion: "acct-v7" });
  assert.equal(result.blocked, true);
  assert.equal(result.command, null);
});

test("missing account version is rejected", () => {
  assert.throws(() => createDecisionCommand(base), /account_state_version_required/);
});

test("incomplete AI intent is not repaired", () => {
  assert.throws(() => createDecisionCommand({ ...base, executionIntent: { symbol: "EUR_USD", side: "BUY", units: 1000 } }, { accountStateVersion: "acct-v7" }), /open_command_protection_size_and_risk_required/);
});

test("unsupported decision action cannot become a broker command", () => {
  assert.throws(() => createDecisionCommand({ ...base, action: "UNKNOWN" }, { accountStateVersion: "acct-v7" }), /unsupported_action/);
});

test("NO_TRADE becomes an explicit no-op command and never a broker action", () => {
  const result = createDecisionCommand({
    ...base,
    action: "NO_TRADE",
    executionIntent: { symbol: "EUR_USD", side: null, units: null, stopLoss: null, takeProfit: null },
  }, { accountStateVersion: "acct-v7" });
  assert.equal(result.blocked, false);
  assert.equal(result.command.action, "NO_TRADE");
  assert.equal(result.command.units, null);
});


test("recommendation-only decision cannot become an executable command", () => {
  const result = createDecisionCommand({ ...base, executable: false }, { accountStateVersion: "acct-v7" });
  assert.equal(result.blocked, true);
  assert.equal(result.reason, "ai_core_decision_not_authorized_for_execution");
  assert.equal(result.command, null);
});

test("human-approval decision cannot bypass the approval gate", () => {
  const result = createDecisionCommand({ ...base, requiresHumanApproval: true }, { accountStateVersion: "acct-v7" });
  assert.equal(result.blocked, true);
  assert.equal(result.command, null);
});
