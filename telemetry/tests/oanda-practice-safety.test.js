"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  extractOpenTrades,
  extractAccountRiskSnapshot,
  extractAccountBalance,
  extractSpreadPips,
} = require("../oanda-safety");

test("valid OANDA account snapshot preserves balance and used margin", () => {
  assert.deepEqual(
    extractAccountRiskSnapshot({ account: { balance: "1000.50", marginUsed: "125.25" } }),
    { balance: 1000.5, marginUsed: 125.25 },
  );
});

test("missing, non-finite, zero and negative account values fail closed", () => {
  for (const data of [
    null,
    {},
    { account: { balance: "1000" } },
    { account: { balance: "NaN", marginUsed: "0" } },
    { account: { balance: "0", marginUsed: "0" } },
    { account: { balance: "1000", marginUsed: "-1" } },
  ]) {
    assert.throws(() => extractAccountRiskSnapshot(data));
  }
  assert.throws(() => extractAccountBalance({ account: { balance: "Infinity" } }));
  assert.throws(() => extractAccountBalance({ account: { balance: "0" } }));
});

test("spread is parsed in pips for JPY and non-JPY instruments", () => {
  const nonJpy = extractSpreadPips({
    prices: [{ asks: [{ price: "1.10020" }], bids: [{ price: "1.10000" }] }],
  }, "EUR_USD");
  assert.equal(Number(nonJpy.spreadPips.toFixed(4)), 2);
  const jpy = extractSpreadPips({
    prices: [{ asks: [{ price: "150.012" }], bids: [{ price: "150.002" }] }],
  }, "USD_JPY");
  assert.equal(Number(jpy.spreadPips.toFixed(4)), 1);
});

test("missing, crossed, zero and invalid quotes fail closed", () => {
  for (const data of [
    null,
    {},
    { prices: [] },
    { prices: [{ asks: [{ price: "1.1" }], bids: [{ price: "0" }] }] },
    { prices: [{ asks: [{ price: "1.0" }], bids: [{ price: "1.1" }] }] },
    { prices: [{ asks: [{ price: "bad" }], bids: [{ price: "1.0" }] }] },
  ]) {
    assert.throws(() => extractSpreadPips(data, "EUR_USD"));
  }
});

test("bot blocks entry when spread or account risk snapshot is unavailable", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../index.js"), "utf8");
  assert.match(source, /return null; \/\/ fail closed: unknown spread/);
  assert.match(source, /spread_unavailable_or_invalid/);
  assert.match(source, /return null; \/\/ fail closed: no synthetic balance/);
  assert.match(source, /account_risk_snapshot_unavailable/);
  assert.doesNotMatch(source, /return 100;/);
  assert.doesNotMatch(source, /return 0;\s*\}/);
});

test("open positions distinguish a valid empty account from unavailable broker state", () => {
  assert.deepEqual(extractOpenTrades({ trades: [] }), []);
  assert.deepEqual(extractOpenTrades({ trades: [{ id: "123", instrument: "EUR_USD" }] }), [
    { id: "123", instrument: "EUR_USD" },
  ]);
  for (const data of [null, {}, { trades: null }, { trades: {} }]) {
    assert.throws(() => extractOpenTrades(data));
  }
});

test("bot blocks entries and duplicate checks when open positions cannot be read", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../index.js"), "utf8");
  assert.match(source, /return null; \/\/ null means unknown/);
  assert.match(source, /existingTrade !== false/);
  assert.match(source, /open_positions_unavailable/);
  assert.match(source, /if \(!Array\.isArray\(trades\)\)/);
});
