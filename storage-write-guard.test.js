"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { ShadowLabManager } = require("../managers/ShadowLabManager");
const { KnowledgeManager } = require("../managers/KnowledgeManager");

test("Shadow LAB pauses research projection before any DB read when the 3 GiB budget is constrained", async () => {
  let calls = 0;
  const manager = new ShadowLabManager({
    db: { get: async () => { calls++; return null; }, all: async () => { calls++; return []; }, run: async () => { calls++; return { changes: 1 }; } },
    canWrite: async () => false,
  });
  const result = await manager.reconcileOnce();
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "storage_budget_blocked");
  assert.equal(calls, 0);
  assert.equal(manager._lastId, 0);
});

test("Shadow LAB pauses expectancy snapshots before reading or writing when budget is constrained", async () => {
  let calls = 0;
  const manager = new ShadowLabManager({
    db: { get: async () => { calls++; return null; }, all: async () => { calls++; return []; }, run: async () => { calls++; return { changes: 1 }; } },
    canWrite: async () => false,
  });
  const result = await manager.snapshotExpectancy("ALL");
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "storage_budget_blocked");
  assert.equal(calls, 0);
});

test("Knowledge Layer remains available to consolidate existing evidence", async () => {
  const manager = new KnowledgeManager({
    db: { all: async () => [], get: async () => null, run: async () => ({ changes: 0 }) },
    logger: { info() {}, error() {} },
  });
  const result = await manager.snapshotAll();
  assert.equal(result.ok, true);
  assert.equal(manager._building, false);
});
