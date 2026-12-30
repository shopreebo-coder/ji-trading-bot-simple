"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createSafeFilesystemProjectReader, mountForexAICore } = require("../integrations/host-adapter");

test("filesystem project reader reads only allowlisted regular files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "forex-core-"));
  await fs.mkdir(path.join(root, "telemetry"));
  await fs.writeFile(path.join(root, "package.json"), '{"name":"forex-engine"}');
  await fs.writeFile(path.join(root, "telemetry", "server.js"), "// telemetry host");
  const reader = createSafeFilesystemProjectReader({ rootDir: root });
  const result = await reader.inspect({ areas: ["architecture"] });
  assert.equal(result.readOnly, true);
  assert.ok(result.files.some(file => file.path === "package.json"));
  assert.ok(result.files.some(file => file.path === "telemetry/server.js"));
  await assert.rejects(() => reader.inspect({ areas: ["../../etc"] }), /project_reader_area_not_allowlisted/);
  await fs.rm(root, { recursive: true, force: true });
});

test("mount attaches the authenticated central agent control plane without a feature flag", () => {
  let mounted = null;
  const app = { use(prefix, router) { mounted = { prefix, router }; } };
  const router = {};
  const result = mountForexAICore(app, { createRouter: () => router });
  assert.equal(result.mounted, true);
  assert.equal(result.tradingAuthority, "central_live_runtime");
  assert.equal(mounted.prefix, "/api/ai-core");
  assert.equal(mounted.router, router);
});
