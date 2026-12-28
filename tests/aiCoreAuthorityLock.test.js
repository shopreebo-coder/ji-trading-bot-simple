"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");

test("new entries remain locked until central AI Core authority is ready", () => {
  assert.match(source, /const AI_CORE_ENTRY_AUTHORITY_READY = false/);
  const place = source.slice(source.indexOf("async function placeTrade"), source.indexOf("async function closeTrade"));
  assert.match(place, /if\s*\(!AI_CORE_ENTRY_AUTHORITY_READY\)/);
});

test("legacy position manager cannot make exit decisions before central authority", () => {
  const start = source.indexOf("async function manageTrades()");
  const end = source.indexOf("// ── STRATEGY", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const manager = source.slice(start, end);
  assert.match(manager, /if\s*\(!AI_CORE_ENTRY_AUTHORITY_READY\)/);
  assert.ok(manager.indexOf("if (!AI_CORE_ENTRY_AUTHORITY_READY)") < manager.indexOf("const trades = await getOpenTrades()"));
});

test("legacy strategy remains blocked before signal evaluation can reach entries", () => {
  const start = source.indexOf("async function strategy(symbol)");
  assert.notEqual(start, -1);
  const strategy = source.slice(start, start + 5000);
  assert.match(strategy, /if\s*\(!AI_CORE_ENTRY_AUTHORITY_READY\)/);
});
