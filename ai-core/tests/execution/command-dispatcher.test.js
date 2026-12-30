"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { CommandDispatcher } = require("../../execution/command-dispatcher");

function command() {
  const now = Date.now();
  return { apiVersion: "1.0", messageId: "dispatch-123456", decisionId: "decision-1", correlationId: "corr-1", createdAt: new Date(now - 100).toISOString(), expiresAt: new Date(now + 10000).toISOString(), sourceSnapshotHash: "snapshot-hash", accountStateVersion: "account-v4", action: "OPEN", reasonCode: "ai_core_entry", symbol: "EUR_USD", side: "BUY", units: 100, riskPercent: 0.5, stopLoss: 1.08, takeProfit: 1.10 };
}
function setup(overrides = {}) {
  const events = []; let executions = 0;
  const dispatcher = new CommandDispatcher({
    getCurrentState: async () => ({ available: true, accountStateVersion: "account-v4", sourceSnapshotHash: "snapshot-hash" }),
    validateSafety: async () => ({ allowed: true }),
    executeBrokerCommand: async () => { executions++; return { status: "FILLED", brokerTransactionId: "tx-1" }; },
    recordEvent: async event => events.push(event),
    ...overrides,
  });
  return { dispatcher, events, get executions() { return executions; } };
}

test("dispatches only after current-state and safety validation", async () => {
  const s = setup();
  const result = await s.dispatcher.dispatch(command());
  assert.equal(result.status, "FILLED");
  assert.equal(s.executions, 1);
  assert.equal(s.events.at(-1).type, "COMMAND_RESULT");
});

test("stale account version is vetoed before broker call", async () => {
  const s = setup({ getCurrentState: async () => ({ available: true, accountStateVersion: "account-old", sourceSnapshotHash: "snapshot-hash" }) });
  const result = await s.dispatcher.dispatch(command());
  assert.equal(result.status, "REJECTED");
  assert.equal(result.reason, "stale_account_state");
  assert.equal(s.executions, 0);
});

test("safety layer can veto but cannot rewrite the command", async () => {
  const s = setup({ validateSafety: async () => ({ allowed: false, reason: "exposure_limit" }) });
  const result = await s.dispatcher.dispatch(command());
  assert.equal(result.reason, "exposure_limit");
  assert.equal(s.executions, 0);
});

test("duplicate message id never executes twice", async () => {
  const s = setup();
  const cmd = command();
  await s.dispatcher.dispatch(cmd);
  const duplicate = await s.dispatcher.dispatch(cmd);
  assert.equal(duplicate.duplicate, true);
  assert.equal(s.executions, 1);
});

test("broker timeout is UNKNOWN and is not retried", async () => {
  const s = setup({ executeBrokerCommand: async () => { throw new Error("socket timeout"); } });
  const cmd = command();
  const result = await s.dispatcher.dispatch(cmd);
  assert.equal(result.status, "UNKNOWN");
  const duplicate = await s.dispatcher.dispatch(cmd);
  assert.equal(duplicate.duplicate, true);
});

test("event persistence failure after broker execution remains UNKNOWN, never REJECTED", async () => {
  let executions = 0;
  const dispatcher = new CommandDispatcher({
    getCurrentState: async () => ({ available: true, accountStateVersion: "account-v4", sourceSnapshotHash: "snapshot-hash" }),
    validateSafety: async () => ({ allowed: true }),
    executeBrokerCommand: async () => { executions++; return { status: "FILLED", brokerTransactionId: "tx-2" }; },
    recordEvent: async event => { if (event.type === "COMMAND_RESULT") throw new Error("database unavailable"); },
  });
  const cmd = command();
  const result = await dispatcher.dispatch(cmd);
  assert.equal(result.status, "UNKNOWN");
  assert.equal(executions, 1);
  const duplicate = await dispatcher.dispatch(cmd);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, "UNKNOWN");
  assert.equal(executions, 1);
});

test("NO_TRADE and HOLD are recorded without calling the broker", async () => {
  const events = [];
  let brokerCalls = 0;
  const dispatcher = new CommandDispatcher({
    getCurrentState: async () => ({ available: true, accountStateVersion: "acct-v1", sourceSnapshotHash: "snap-v1" }),
    validateSafety: async () => ({ allowed: true }),
    executeBrokerCommand: async () => { brokerCalls += 1; return { status: "FILLED" }; },
    recordEvent: async event => events.push(event),
    clock: () => 1_800_000_000_000,
  });
  for (const action of ["NO_TRADE", "HOLD"]) {
    const result = await dispatcher.dispatch({
      apiVersion: "1.0", messageId: `msg-${action}`, decisionId: "decision-1", correlationId: "cycle-1",
      createdAt: new Date(1_800_000_000_000).toISOString(), expiresAt: new Date(1_800_000_015_000).toISOString(),
      sourceSnapshotHash: "snap-v1", accountStateVersion: "acct-v1", action, reasonCode: "no_change",
    });
    assert.equal(result.status, "NO_ACTION");
  }
  assert.equal(brokerCalls, 0);
  assert.equal(events.length, 2);
});
