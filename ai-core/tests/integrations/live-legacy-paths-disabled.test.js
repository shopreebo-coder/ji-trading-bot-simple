"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const liveSource = fs.readFileSync(path.join(__dirname, "../../../index.js"), "utf8");
function functionSource(name) {
  const start = liveSource.indexOf(`async function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const next = liveSource.indexOf("\nasync function ", start + 1);
  return liveSource.slice(start, next === -1 ? liveSource.length : next);
}

test("legacy trade entry, close, management and strategy paths fail closed immediately", () => {
  for (const [name, expected] of [
    ["placeTrade", "legacy_place_trade_disabled_ai_core_only"],
    ["closeTrade", "legacy_close_trade_disabled_ai_core_only"],
    ["manageTrades", "legacy_trade_management_disabled_ai_core_only"],
    ["strategy", "legacy_strategy_disabled_central_ai_core_is_authority"],
  ]) {
    const source = functionSource(name);
    assert.match(source, new RegExp(`throw new Error\\("${expected}"\\)`), `${name} must throw its fail-closed guard`);
    const guard = source.indexOf(`throw new Error("${expected}")`);
    const firstBodyStatement = source.indexOf("\n", source.indexOf("{") + 1);
    assert.ok(guard > firstBodyStatement && guard - firstBodyStatement < 100, `${name} guard must be at the start of the function`);
  }
});

test("active telemetry price lookups use the Live-owned broker gateway", () => {
  for (const name of ["checkBlockedOutcomes", "checkAlmostTradeOutcomes"]) {
    const source = functionSource(name);
    assert.match(source, /getLiveBrokerPort\(\)\.getPrice\(/, `${name} must use the shared broker gateway`);
    assert.doesNotMatch(source, /axios\.(?:get|post|put|patch|delete)\(/, `${name} must not open a direct HTTP path`);
  }
});
