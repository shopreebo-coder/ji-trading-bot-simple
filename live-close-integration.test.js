"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "../../..");

test("Live no longer contains an executable legacy close path", () => {
  const source = fs.readFileSync(path.join(root, "index.js"), "utf8");
  for (const [name, marker] of [
    ["placeTrade", "legacy_place_trade_disabled_ai_core_only"],
    ["closeTrade", "legacy_close_trade_disabled_ai_core_only"],
    ["manageTrades", "legacy_trade_management_disabled_ai_core_only"],
    ["strategy", "legacy_strategy_disabled_central_ai_core_is_authority"],
  ]) {
    const match = source.match(new RegExp(`async function ${name}\\([^)]*\\) \\{([\\s\\S]*?)\\n\\}`));
    assert.ok(match, `${name} wrapper exists`);
    assert.match(match[1], new RegExp(marker));
    assert.doesNotMatch(match[1], /axios\.(?:get|post|put|patch|delete)|BASE_URL/);
  }
  assert.match(source, /await aiCore\.runCycle\(\{ allowEntries: closeRecoveryReady \}\)/);
});

test("Live reconciler uses the same broker gateway as trading and recovery", () => {
  const live = fs.readFileSync(path.join(root, "index.js"), "utf8");
  const gateway = fs.readFileSync(path.join(root, "live/oanda-broker-gateway.js"), "utf8");
  const read = fs.readFileSync(path.join(root, "live/oanda-read-adapter.js"), "utf8");
  assert.match(live, /getClosedTrades: async \(count\) => brokerPort\.getClosedTrades\(count\)/);
  assert.match(live, /getTransaction: async \(id\) => brokerPort\.getTransaction\(id\)/);
  assert.match(live, /await initializeLiveTelemetryReconciler\(\)/);
  assert.match(gateway, /getClosedTrades: \(\.\.\.args\) => read\.getClosedTrades\(\.\.\.args\)/);
  assert.match(read, /state: "CLOSED"/);
});

test("API parent has no OANDA network client and does not start a second reconciler", () => {
  const source = fs.readFileSync(path.join(root, "telemetry/server.js"), "utf8");
  const start = source.indexOf("const telemetryReconciler = new TelemetryReconciler(");
  const end = source.indexOf("\n});", start) + 4;
  assert.ok(start >= 0 && end > start);
  assert.match(source.slice(start, end), /oanda:\s*null/);
  assert.match(source, /id: "telemetry-reconciler",\s*enabled: false,\s*toggleable: false/);
});
