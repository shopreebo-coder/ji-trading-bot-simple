"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { KnowledgeManager } = require("../managers/KnowledgeManager");
const { ShadowLabManager } = require("../managers/ShadowLabManager");

test("Knowledge Layer continues consolidating collected data when optional research writes are paused", async () => {
  const manager = new KnowledgeManager({
    db: { all: async () => [], get: async () => null, run: async () => ({ changes: 0 }) },
    canWrite: async () => false,
    logger: { info() {}, error() {} },
  });
  const result = await manager.snapshotAll();
  assert.equal(result.skipped, undefined);
  assert.equal(result.ok, true);
  assert.equal(manager._building, false);
  assert.equal(manager._lastStoragePause, null);
});

test("Shadow LAB pauses reconciliation before reading or writing when storage is constrained", async () => {
  let calls = 0;
  const manager = new ShadowLabManager({
    db: {
      get: async () => { calls++; return null; },
      all: async () => { calls++; return []; },
      run: async () => { calls++; return { changes: 1 }; },
    },
    canWrite: async () => false,
    logger: { info() {}, error() {} },
  });
  const result = await manager.reconcileOnce();
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "storage_budget_blocked");
  assert.equal(calls, 0);
  assert.equal(manager.getStats().lastId, 0);
});

test("Shadow LAB blocks direct expectancy snapshot writes when storage is constrained", async () => {
  const manager = new ShadowLabManager({
    db: { get: async () => null, all: async () => [], run: async () => ({ changes: 0 }) },
    canWrite: async () => false,
    logger: { info() {}, error() {} },
  });
  const result = await manager.snapshotExpectancy("ALL");
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "storage_budget_blocked");
});
