"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../../index.js"), "utf8");

test("all five managed exit reasons route through durable close orchestration", () => {
  for (const reason of [
    "PROFIT PROTECTION",
    "MOMENTUM LOST",
    "EXIT_FLOOR_TRIGGERED",
    "EARLY EXIT",
    "TIME EXIT",
  ]) {
    const at = source.indexOf(`const reason = "${reason}"`);
    assert.notEqual(at, -1, `missing exit reason: ${reason}`);
    const section = source.slice(at, at + 1800);
    assert.match(section, /closeTrade\(trade, reason, buildCloseMetadata\(reason\)\)/, reason);
  }
});

test("close event is committed before local trade state cleanup", () => {
  const at = source.indexOf("async function closeTrade(trade, reason, metadata)");
  assert.notEqual(at, -1);
  assert.match(source.slice(at, at + 600), /closeRecoveryRuntime\.close/);
  assert.match(source, /if \(!closeResult\.ok\) continue;\s*cleanupTradeState\(\);/);
  assert.doesNotMatch(source, /await closeTrade\(trade\.id\)/);
});

test("unresolved closes gate entries but do not disable manageTrades", () => {
  const strategyAt = source.indexOf("async function strategy(symbol)");
  const manageAt = source.indexOf("async function manageTrades()");
  assert.ok(strategyAt > manageAt);
  assert.match(source.slice(strategyAt, strategyAt + 600), /listPendingCloseIntents/);
  assert.match(source.slice(manageAt, strategyAt), /async function manageTrades/);
});
