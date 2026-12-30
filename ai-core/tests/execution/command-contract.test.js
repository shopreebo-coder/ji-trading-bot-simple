"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { validateCommand, CommandLedger } = require("../../execution/command-contract");

function valid(overrides = {}) {
  const now = Date.now();
  return {
    apiVersion: "1.0", messageId: "msg-123456789012", decisionId: "dec-123", correlationId: "cor-123",
    createdAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 15000).toISOString(),
    sourceSnapshotHash: "sha256:abc", accountStateVersion: "acct:17", action: "OPEN", reasonCode: "model_entry",
    symbol: "EUR_USD", side: "BUY", units: 100, riskPercent: 0.5, stopLoss: 1.08, takeProfit: 1.10,
    ...overrides,
  };
}

test("validates a complete OPEN command", () => {
  assert.equal(validateCommand(valid()).action, "OPEN");
});

test("rejects missing protection on OPEN", () => {
  assert.throws(() => validateCommand(valid({ stopLoss: null })), /open_command_protection_size_and_risk/);
});

test("rejects expired command", () => {
  const now = Date.now();
  assert.throws(() => validateCommand(valid({ createdAt: new Date(now - 20000).toISOString(), expiresAt: new Date(now - 10000).toISOString() })), /command_expired/);
});

test("rejects unknown action", () => {
  assert.throws(() => validateCommand(valid({ action: "BUY_NOW" })), /unsupported_action/);
});

test("ledger rejects replay and conflicting reuse", () => {
  const command = validateCommand(valid());
  const ledger = new CommandLedger();
  assert.equal(ledger.claim(command).claimed, true);
  assert.equal(ledger.claim(command).claimed, false);
  assert.throws(() => ledger.claim({ ...command, units: 200 }), /message_id_reused/);
});


test("command contract rejects unknown API versions", () => {
  const now = Date.now();
  const command = {
    apiVersion: "2.0", messageId: "msg-version-test", decisionId: "dec-1", correlationId: "corr-1",
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 10_000).toISOString(),
    sourceSnapshotHash: "snapshot", accountStateVersion: "account", action: "NO_TRADE", reasonCode: "test",
  };
  assert.throws(() => validateCommand(command, now), /unsupported_api_version/);
});


test("rejects unknown command envelope fields instead of silently ignoring them", () => {
  assert.throws(() => validateCommand(valid({ brokerUrl: "https://example.invalid" })), /unknown_command_field:brokerUrl/);
});

test("rejects unknown nested payloads in command envelope", () => {
  assert.throws(() => validateCommand(valid({ metadata: { overrideRisk: true } })), /unknown_command_field:metadata/);
});
