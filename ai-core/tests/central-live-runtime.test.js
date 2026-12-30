"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { validateConfig, validateModelAndPolicyConfig, isBrokerExecutionApproved, resolveRiskFraction } = require("../integrations/central-live-runtime");
const { normalizeVerifiedDayStartBaseline } = require("../integrations/verified-day-start-baseline");

const specs = [{ symbol: "EUR_USD", pricePrecision: 5, minStopDistance: 0.0001, minTradeUnits: 1, tradeUnitSteps: 1, tradeable: true }];
const env = { GEMINI_API_KEY: "test-key", GEMINI_MODEL: "test-model", SYMBOLS: "EUR_USD", RISK_PERCENT: "0.0025", MAX_OPEN_TRADES: "3", MAX_DAILY_TRADES: "10" };
const policy = {
  maxDailyLossPercent: 2, maxDrawdownPercent: 5, maxGrossExposurePercent: 100,
  maxOpenPositions: 3, maxDailyTrades: 10, minMarginAvailable: 0, maxRiskPercent: 0.25,
  pricePrecision: { EUR_USD: 5 }, minStopDistance: { EUR_USD: 0.0001 },
  minTradeUnits: { EUR_USD: 1 }, tradeUnitSteps: { EUR_USD: 1 }, stopLossTighteningOnly: true,
};

test("central Live config converts legacy risk fraction into percentage points", () => {
  assert.equal(validateModelAndPolicyConfig({ env: { ...env, RISK_PERCENT: "0.01" } }).maxRiskPercent, 1);
  assert.equal(validateModelAndPolicyConfig({ env: { ...env, RISK_PERCENT: "0.0025" } }).maxRiskPercent, 0.25);
  assert.throws(() => validateModelAndPolicyConfig({ env: { ...env, RISK_PERCENT: "1.5" } }), /execution_policy_environment_limits_invalid/);
});

test("new candidate defaults to 0.25 percent risk when no legacy risk variable is configured", () => {
  assert.equal(resolveRiskFraction({}), 0.0025);
  assert.equal(validateModelAndPolicyConfig({ env: { GEMINI_API_KEY: "test-key", GEMINI_MODEL: "test-model", SYMBOLS: "EUR_USD" } }).maxRiskPercent, 0.25);
});

test("RISK_PER_TRADE is accepted only with an explicit unit and is normalized once", () => {
  assert.equal(resolveRiskFraction({ RISK_PER_TRADE: "0.01", RISK_PER_TRADE_UNIT: "fraction" }), 0.01);
  assert.equal(resolveRiskFraction({ RISK_PER_TRADE: "1", RISK_PER_TRADE_UNIT: "percent" }), 0.01);
  assert.equal(resolveRiskFraction({ RISK_PER_TRADE: "1%" }), 0.01);
  assert.throws(() => resolveRiskFraction({ RISK_PER_TRADE: "0.01" }), /risk_per_trade_unit_required/);
  assert.throws(() => resolveRiskFraction({ RISK_PERCENT: "0.01", RISK_PER_TRADE: "0.01", RISK_PER_TRADE_UNIT: "fraction" }), /risk_config_ambiguous/);
  assert.equal(validateModelAndPolicyConfig({ env: { ...env, RISK_PERCENT: undefined, RISK_PER_TRADE: "1", RISK_PER_TRADE_UNIT: "percent" } }).maxRiskPercent, 1);
});

test("verified NAV baseline importer accepts only exact UTC midnight and traceable OANDA evidence", () => {
  const input = { accountId: "practice-account", environment: "practice", utcDay: "2026-12-29", observedAt: "2026-12-29T00:00:00.000Z", equity: "20.00", source: "oanda_account_statement", evidenceRef: "OANDA statement 2026-12-29" };
  assert.equal(normalizeVerifiedDayStartBaseline(input).equity, 20);
  assert.throws(() => normalizeVerifiedDayStartBaseline({ ...input, observedAt: "2026-12-29T00:00:01.000Z" }), /exact_utc_midnight/);
  assert.throws(() => normalizeVerifiedDayStartBaseline({ ...input, utcDay: "2026-99-99" }), /utc_day_invalid/);
  assert.throws(() => normalizeVerifiedDayStartBaseline({ ...input, source: "guess" }), /source_invalid/);
  assert.throws(() => normalizeVerifiedDayStartBaseline({ ...input, evidenceRef: "" }), /evidence_reference_required/);
});

test("central Live config derives instrument constraints from verified OANDA metadata", () => {
  assert.deepEqual(validateConfig({ env, accountId: "practice-account", brokerEnvironment: "practice", symbols: ["EUR_USD"], instrumentSpecifications: specs }), policy);
  assert.throws(() => validateConfig({ env, accountId: "practice-account", brokerEnvironment: "practice", symbols: ["EUR_USD", "GBP_USD"], instrumentSpecifications: specs }), /instrument_spec_missing_or_invalid:GBP_USD/);
  assert.throws(() => validateConfig({ env, accountId: "practice-account", brokerEnvironment: "practice", symbols: ["EUR_USD"], instrumentSpecifications: [{ ...specs[0], tradeable: false }] }), /instrument_spec_missing_or_invalid:EUR_USD/);
  assert.throws(() => validateConfig({ env: {}, accountId: "a", brokerEnvironment: "practice", symbols: ["EUR_USD"], instrumentSpecifications: specs }), /central_ai_model_configuration_required/);
  assert.throws(() => validateConfig({ env, accountId: "", brokerEnvironment: "practice", symbols: ["EUR_USD"], instrumentSpecifications: specs }), /oanda_account_credentials_required/);
});

test("supervisor preflight validates model and scalar limits without OANDA credentials or instrument JSON", () => {
  assert.equal(validateModelAndPolicyConfig({ env }).maxOpenPositions, 3);
  assert.throws(() => validateModelAndPolicyConfig({ env: { ...env, GEMINI_API_KEY: undefined } }), /central_ai_model_configuration_required/);
  const source = fs.readFileSync(path.join(__dirname, "../../telemetry/server.js"), "utf8");
  const preflight = source.slice(source.indexOf("function assertMandatoryCentralAICoreConfiguration()"), source.indexOf("app.listen(PORT"));
  assert.match(preflight, /validateModelAndPolicyConfig/);
  assert.doesNotMatch(preflight, /OANDA_API_KEY|OANDA_ACCOUNT_ID|validateConfig/);
});

test("Live endpoint requires a separate explicit approval flag", () => {
  assert.throws(() => validateConfig({ env, accountId: "a", brokerEnvironment: "live", symbols: ["EUR_USD"], instrumentSpecifications: specs }), /live_environment_requires_separate_approval/);
});

test("production bot loop uses only the central AI runtime and has no legacy fallback", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../index.js"), "utf8");
  const loop = source.slice(source.indexOf("async function runBot()"), source.indexOf("// ── BLOCK SUMMARY PRINTER"));
  assert.match(loop, /const aiCore = await initializeCentralAICore\(\)/);
  assert.match(loop, /aiCore\.runCycle\(\{ allowEntries: closeRecoveryReady \}\)/);
  assert.doesNotMatch(loop, /\bstrategy\s*\(/);
  assert.doesNotMatch(loop, /\bmanageTrades\s*\(/);
});


test("OANDA Practice execution remains disabled until a separate explicit approval", () => {
  assert.equal(isBrokerExecutionApproved({ env: {}, brokerEnvironment: "practice" }), false);
  assert.equal(isBrokerExecutionApproved({ env: { AI_CORE_PRACTICE_APPROVED: "false" }, brokerEnvironment: "practice" }), false);
  assert.equal(isBrokerExecutionApproved({ env: { AI_CORE_PRACTICE_APPROVED: "true" }, brokerEnvironment: "practice" }), true);
  assert.equal(isBrokerExecutionApproved({ env: {}, brokerEnvironment: "live" }), false);
  assert.equal(isBrokerExecutionApproved({ env: { AI_CORE_LIVE_APPROVED: "true" }, brokerEnvironment: "live" }), true);
  assert.equal(isBrokerExecutionApproved({ env: { AI_CORE_LIVE_APPROVED: "true" }, brokerEnvironment: "unknown" }), false);
});
