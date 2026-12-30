"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createProjectReader } = require("../integrations/project-reader");
const { createToolRegistry } = require("../agent/tool-registry");

test("project reader inspects only allowlisted files and returns hashes", async () => {
  const calls = [];
  const reader = createProjectReader({ readFile: async path => { calls.push(path); return `contents:${path}`; } });
  const result = await reader.inspect({ areas: ["architecture"] });
  assert.deepEqual(calls, ["package.json", "telemetry/server.js", "index.js"]);
  assert.equal(result.readOnly, true);
  assert.equal(result.executionAllowed, false);
  assert.equal(result.files.length, 3);
  assert.match(result.files[0].sha256, /^[a-f0-9]{64}$/);
});

test("project reader rejects arbitrary paths and oversized files", async () => {
  const reader = createProjectReader({ readFile: async () => "x" });
  await assert.rejects(reader.inspect({ areas: ["../../etc/passwd"] }), /area_not_allowlisted/);
  const large = createProjectReader({ readFile: async () => "x".repeat(256 * 1024 + 1) });
  await assert.rejects(large.inspect({ areas: ["architecture"] }), /file_limit_exceeded/);
});

test("central agent registry exposes project inspection only when host injects reader", async () => {
  const unavailable = createToolRegistry();
  await assert.rejects(unavailable.invoke("inspect_engine_project", {}), /project_reader_unavailable/);
  const registry = createToolRegistry({ projectReader: { async inspect({ areas }) { return { areas, readOnly: true }; } } });
  const result = await registry.invoke("inspect_engine_project", { areas: ["telemetry"] });
  assert.deepEqual(result.areas, ["telemetry"]);
  assert.equal(result.readOnly, true);
  await assert.rejects(registry.invoke("write_project_file", {}), /tool_not_allowlisted/);
});
