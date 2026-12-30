"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const controlPath = path.join(os.tmpdir(), `shadow-master-${process.pid}-${Date.now()}.json`);
process.env.RUNTIME_MODULES_FILE = controlPath;
const { RuntimeModuleRegistry } = require("../../managers/RuntimeModuleRegistry");
const { getRuntimeEnabled, readRuntimeState } = require("../../runtime-control");

test.after(() => { try { fs.unlinkSync(controlPath); } catch (_) {} });

test("Shadow Engines master switch controls all legacy engine gates as one reversible group", async () => {
  const calls = [];
  const ids = ["shadow-a", "shadow-b", "shadow-c", "shadow-d", "shadow-d-meta", "shadow-m", "shadow-gate"];
  const lifecycle = {
    start() { for (const id of ids) require("../../runtime-control").setRuntimeEnabled(id, true); calls.push("start"); },
    stop() { for (const id of ids) require("../../runtime-control").setRuntimeEnabled(id, false); calls.push("stop"); },
  };
  const registry = new RuntimeModuleRegistry({ logger: { error() {} } });
  for (const id of ids) registry.register({ id, enabled: false, toggleable: false, control: true });
  registry.register({ id: "shadow-engines", enabled: false, lifecycle });
  await registry.startInitial();
  assert.ok(ids.every(id => getRuntimeEnabled(id) === false));
  await registry.setEnabled("shadow-engines", true);
  assert.ok(ids.every(id => getRuntimeEnabled(id) === true));
  await registry.setEnabled("shadow-engines", false);
  assert.ok(ids.every(id => getRuntimeEnabled(id) === false));
  assert.deepEqual(calls, ["start", "stop"]);
  assert.equal(readRuntimeState().modules["shadow-d-meta"], false);
});

test("Shadow Lab master switch independently controls only the research reconciler lifecycle", async () => {
  const { setRuntimeEnabled } = require("../../runtime-control");
  const calls = [];
  const lifecycle = {
    start() { calls.push("start-research"); },
    stop() { calls.push("stop-research"); },
  };
  const registry = new RuntimeModuleRegistry({ logger: { error() {} } });
  registry.register({ id: "shadow-lab", enabled: false, lifecycle });
  await registry.startInitial();
  await registry.setEnabled("shadow-lab", true);
  await registry.setEnabled("shadow-lab", false);
  assert.deepEqual(calls, ["start-research", "stop-research"]);
});
