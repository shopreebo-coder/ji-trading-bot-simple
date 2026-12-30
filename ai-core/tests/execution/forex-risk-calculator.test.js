"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveQuoteToAccountRate, calculateForexRiskPercent } = require("../../execution/forex-risk-calculator");

const now = Date.parse("2026-12-08T12:00:00.000Z");

test("uses identity conversion when quote and account currencies match", () => {
  assert.equal(resolveQuoteToAccountRate({ quoteCurrency: "USD", accountCurrency: "USD", nowMs: now }), 1);
});

test("converts quote currency using direct bid conservatively", () => {
  const rate = resolveQuoteToAccountRate({ quoteCurrency: "EUR", accountCurrency: "GBP", nowMs: now, conversionRates: {
    EUR_GBP: { bid: 0.85, ask: 0.851, observedAt: new Date(now).toISOString() },
  } });
  assert.equal(rate, 0.85);
});

test("converts quote currency using inverse ask conservatively", () => {
  const rate = resolveQuoteToAccountRate({ quoteCurrency: "GBP", accountCurrency: "EUR", nowMs: now, conversionRates: {
    EUR_GBP: { bid: 0.85, ask: 0.851, observedAt: new Date(now).toISOString() },
  } });
  assert.equal(rate, 1 / 0.851);
});

test("calculates EURUSD stop risk in USD account currency", () => {
  const result = calculateForexRiskPercent({
    symbol: "EUR_USD", side: "BUY", units: 10_000,
    entryPrice: 1.1002, stopLoss: 1.0992, equity: 10_000,
    accountCurrency: "USD", nowMs: now,
  });
  assert.ok(Math.abs(result.lossInQuoteCurrency - 10) < 1e-9);
  assert.ok(Math.abs(result.lossInAccountCurrency - 10) < 1e-9);
  assert.ok(Math.abs(result.riskPercent - 0.1) < 1e-9);
});

test("calculates cross-currency risk with a fresh conversion quote", () => {
  const result = calculateForexRiskPercent({
    symbol: "EUR_USD", side: "SELL", units: 10_000,
    entryPrice: 1.1, stopLoss: 1.101, equity: 8_000,
    accountCurrency: "GBP", nowMs: now,
    conversionRates: { USD_GBP: { bid: 0.79, ask: 0.791, observedAt: new Date(now).toISOString() } },
  });
  assert.ok(Math.abs(result.lossInAccountCurrency - 7.9) < 1e-9);
  assert.ok(Math.abs(result.riskPercent - (7.9 / 8_000 * 100)) < 1e-9);
});

test("fails closed when conversion rate is missing, stale, or invalid", () => {
  assert.throws(() => resolveQuoteToAccountRate({ quoteCurrency: "USD", accountCurrency: "GBP", nowMs: now, conversionRates: {} }), /pair_unavailable/);
  assert.throws(() => resolveQuoteToAccountRate({ quoteCurrency: "USD", accountCurrency: "GBP", nowMs: now, conversionRates: {
    USD_GBP: { bid: 0.79, ask: 0.8, observedAt: new Date(now - 20_000).toISOString() },
  } }), /rate_stale/);
  assert.throws(() => resolveQuoteToAccountRate({ quoteCurrency: "USD", accountCurrency: "GBP", nowMs: now, conversionRates: {
    USD_GBP: { bid: 0.81, ask: 0.8, observedAt: new Date(now).toISOString() },
  } }), /rate_invalid/);
});

test("rejects non-FX instruments and wrong-side stop losses", () => {
  assert.throws(() => calculateForexRiskPercent({ symbol: "XAU_USD", side: "BUY", units: 1, entryPrice: 2000, stopLoss: 1990, equity: 1000, accountCurrency: "USD", nowMs: now }), /fx_symbol_required/);
  assert.throws(() => calculateForexRiskPercent({ symbol: "EUR_USD", side: "BUY", units: 100, entryPrice: 1.1, stopLoss: 1.11, equity: 1000, accountCurrency: "USD", nowMs: now }), /wrong_side/);
});
