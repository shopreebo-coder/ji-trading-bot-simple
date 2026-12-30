"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { RuntimeModuleRegistry } = require("../../managers/RuntimeModuleRegistry");

test("runtime module settings persist and override environment defaults after restart", async () => {
  const rows = new Map();
  const db = {
    async exec() {},
    async all() { return [...rows].map(([module_id, enabled]) => ({ module_id, enabled })); },
    async run(_sql, id, enabled) { rows.set(id, enabled); return { changes: 1 }; },
  };
  const first = new RuntimeModuleRegistry({ db, logger: { info() {}, error() {} } });
  first.register({ id: "shadow-lab", enabled: false, toggleable: true, lifecycle: { async start() {}, async stop() {} } });
  await first.startInitial();
  await first.setEnabled("shadow-lab", true);
  assert.equal(rows.get("shadow-lab"), 1);

  const second = new RuntimeModuleRegistry({ db, logger: { info() {}, error() {} } });
  second.register({ id: "shadow-lab", enabled: false, toggleable: true, lifecycle: { async start() {}, async stop() {} } });
  await second.startInitial();
  assert.equal(second.getStatus("shadow-lab").runtimeEnabled, true);
});

test("failed persistence rolls back lifecycle and does not publish child control state", async () => {
  const calls = [];
  const db = {
    async exec() {},
    async all() { return []; },
    async run() { throw new Error("database_write_failed"); },
  };
  const registry = new RuntimeModuleRegistry({ db, logger: { info() {}, error() {} } });
  registry.register({ id: "shadow-lab", enabled: false, toggleable: true, control: true,
    lifecycle: { async start() { calls.push("start"); }, async stop() { calls.push("stop"); } } });
  await registry.startInitial();
  await assert.rejects(registry.setEnabled("shadow-lab", true), /database_write_failed/);
  assert.deepEqual(calls, ["start", "stop"]);
  assert.equal(registry.getStatus("shadow-lab").runtimeEnabled, false);
});

test("force-disabled legacy modules cannot be reactivated by stale persisted ON settings", async () => {
  const rows = new Map([["shadow-a", 1], ["shadow-lab", 1], ["selected-engine", 1]]);
  const db = {
    async exec() {},
    async all() { return [...rows].map(([module_id, enabled]) => ({ module_id, enabled })); },
    async run(_sql, id, enabled) { rows.set(id, enabled); return { changes: 1 }; },
  };
  const calls = [];
  const registry = new RuntimeModuleRegistry({ db, logger: { info() {}, error() {} } });
  registry.register({ id: "shadow-a", enabled: false, toggleable: false, control: true, forceDisabled: true,
    lifecycle: { async start() { calls.push("shadow-started"); } } });
  registry.register({ id: "shadow-lab", enabled: false, toggleable: false, forceDisabled: true,
    lifecycle: { async start() { calls.push("lab-started"); } } });
  registry.register({ id: "selected-engine", enabled: false, toggleable: false, forceDisabled: true });
  await registry.startInitial();
  assert.equal(registry.getStatus("shadow-a").runtimeEnabled, false);
  assert.equal(registry.getStatus("shadow-lab").runtimeEnabled, false);
  assert.equal(registry.getStatus("selected-engine").runtimeEnabled, false);
  assert.deepEqual(calls, []);
  assert.equal(rows.get("shadow-a"), 1, "the stale row is not destructively rewritten; runtime remains forced OFF");
  await assert.rejects(registry.setEnabled("shadow-lab", true), /permanently detached|protected/);
});
