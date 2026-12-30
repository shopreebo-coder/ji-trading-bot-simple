"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "../../..");

test("Live market/account read helpers delegate to the Live-owned broker gateway", () => {
  const source = fs.readFileSync(path.join(root, "index.js"), "utf8");
  const section = source.slice(source.indexOf("async function getCandles("), source.indexOf("function calculateUnits("));
  assert.match(section, /getLiveBrokerPort\(\)\.getCandles/);
  assert.match(section, /getLiveBrokerPort\(\)\.getOpenTrades/);
  assert.match(section, /getLiveBrokerPort\(\)\.getPrice/);
  assert.match(section, /getLiveBrokerPort\(\)\.getAccount/);
  assert.doesNotMatch(section, /axios\.(?:get|post|put|patch|delete)/);
});

test("Telemetry API parent explicitly has no OANDA client; Live child owns broker access", () => {
  const source = fs.readFileSync(path.join(root, "telemetry/server.js"), "utf8");
  const start = source.indexOf("const telemetryReconciler = new TelemetryReconciler(");
  const end = source.indexOf("\n});", start) + 4;
  assert.ok(start >= 0 && end > start);
  const block = source.slice(start, end);
  assert.match(block, /oanda:\s*null/);
  assert.match(source, /spawn\("node", \[path\.join\(__dirname, "\.\.", "index\.js"\)\]/);
});

test("Live main loop runs only central AI Core and has no legacy strategy fallback", () => {
  const source = fs.readFileSync(path.join(root, "index.js"), "utf8");
  const start = source.indexOf("async function runBot()");
  const end = source.indexOf("// ── BLOCK SUMMARY PRINTER", start);
  const loop = source.slice(start, end);
  assert.match(loop, /await aiCore\.runCycle\(\{ allowEntries: closeRecoveryReady \}\)/);
  assert.doesNotMatch(loop, /await strategy\(|await manageTrades\(/);
  assert.match(loop, /no legacy fallback/i);
});
