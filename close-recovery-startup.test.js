"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCloseRecoveryStartup } = require("../close-recovery-startup");

test("disabled startup recovery never runs and never grants readiness", async () => {
  let calls = 0;
  const startup = createCloseRecoveryStartup({ reconciler: { migrate: async () => calls++, recoverPendingCloses: async () => calls++ } });
  const result = await startup.run();
  assert.equal(result.status, "DISABLED");
  assert.equal(result.ready, false);
  assert.equal(calls, 0);
  assert.throws(() => startup.assertReady(), /not_ready/);
});

test("enabled startup recovery migrates first and grants readiness only after clean scan", async () => {
  const order = [];
  const startup = createCloseRecoveryStartup({ enabled: true, reconciler: {
    migrate: async () => order.push("migrate"),
    recoverPendingCloses: async () => { order.push("recover"); return { scanned: 2, results: [{ status: "RECONCILED" }, { status: "ALREADY_RECONCILED" }] }; },
  } });
  const [a, b] = await Promise.all([startup.run(), startup.run()]);
  assert.deepEqual(order, ["migrate", "recover"]);
  assert.equal(a.ready, true);
  assert.equal(b.ready, true);
  assert.equal(startup.assertReady(), true);
});

test("unresolved close blocks startup readiness", async () => {
  const startup = createCloseRecoveryStartup({ enabled: true, reconciler: {
    migrate: async () => {},
    recoverPendingCloses: async () => ({ scanned: 1, results: [{ status: "UNCONFIRMED" }] }),
  } });
  const result = await startup.run();
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.ready, false);
  assert.throws(() => startup.assertReady(), /not_ready:BLOCKED/);
});

test("recovery errors fail closed", async () => {
  const startup = createCloseRecoveryStartup({ enabled: true, reconciler: {
    migrate: async () => { throw new Error("db_unavailable"); },
    recoverPendingCloses: async () => assert.fail("must not scan before migration"),
  } });
  const result = await startup.run();
  assert.equal(result.status, "ERROR");
  assert.equal(result.ready, false);
  assert.match(result.error, /db_unavailable/);
});

test("unresolved durable close intents block startup even when reconciliation scan is clean", async () => {
  const startup = createCloseRecoveryStartup({ enabled: true, getCloseRecoverySnapshot: async () => ({
    intents: [{ intent_id: "i-1", trade_id: "T-1", status: "SUBMITTING" }],
    unresolvedTotal: 1, truncated: false, committingReconciliations: 0,
  }), reconciler: {
    migrate: async () => {},
    recoverPendingCloses: async () => ({ scanned: 0, results: [] }),
  } });
  const result = await startup.run();
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.ready, false);
  assert.equal(result.recoverySnapshot.unresolvedTotal, 1);
});

test("truncated close-intent scan blocks startup rather than granting false readiness", async () => {
  const startup = createCloseRecoveryStartup({ enabled: true, getCloseRecoverySnapshot: async () => ({
    intents: [{ intent_id: "i-1" }], unresolvedTotal: 101, truncated: true, committingReconciliations: 0,
  }), reconciler: {
    migrate: async () => {},
    recoverPendingCloses: async () => ({ scanned: 0, results: [] }),
  } });
  const result = await startup.run();
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.ready, false);
});

test("unresolved reconciliation commit blocks startup readiness", async () => {
  const startup = createCloseRecoveryStartup({ enabled: true, getCloseRecoverySnapshot: async () => ({
    intents: [], unresolvedTotal: 0, truncated: false, committingReconciliations: 1,
  }), reconciler: {
    migrate: async () => {},
    recoverPendingCloses: async () => ({ scanned: 0, results: [] }),
  } });
  const result = await startup.run();
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.ready, false);
});

test("startup resolves durable close intents before granting readiness", async () => {
  const calls = [];
  const reconciler = {
    async migrate() { calls.push("migrate"); },
    async recoverPendingCloses() { calls.push("reconcile-pending"); return { scanned: 0, results: [] }; },
  };
  const closeIntentRecovery = { async recoverPending(intents) { calls.push(["intent-recovery", intents.length]); return { scanned: intents.length, results: intents.map(() => ({ status: "RECONCILED" })), ready: true }; } };
  let snapshotCalls = 0;
  const getCloseRecoverySnapshot = async () => { snapshotCalls++; return { intents: snapshotCalls === 1 ? [{ intent_id: "I-1", trade_id: "T-1", transaction_cursor: "10", status: "UNKNOWN" }] : [], unresolvedTotal: 0, truncated: false, committingReconciliations: 0 }; };
  const startup = createCloseRecoveryStartup({ reconciler, closeIntentRecovery, getCloseRecoverySnapshot, enabled: true });
  const state = await startup.run();
  assert.equal(state.ready, true);
  assert.deepEqual(calls, ["migrate", ["intent-recovery", 1], "reconcile-pending"]);
});
