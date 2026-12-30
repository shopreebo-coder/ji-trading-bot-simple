"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { validateModelOutput, parseModelOutput } = require("../core/model-output");

test("accepts a complete OPEN_POSITION decision", () => {
  const result = validateModelOutput({ action: "OPEN_POSITION", rationale: "Trend and spread acceptable", confidence: 0.8, side: "BUY", units: 1000, stopLoss: 1.075, takeProfit: 1.09, riskPercent: 0.5 });
  assert.equal(result.side, "BUY");
  assert.equal(result.units, 1000);
});
test("rejects OPEN_POSITION without explicit protection and size", () => {
  assert.throws(() => validateModelOutput({ action: "OPEN_POSITION", rationale: "entry", confidence: 0.8, side: "BUY" }), /model_open_parameters_required/);
});
test("rejects free-form or unknown execution fields", () => {
  assert.throws(() => validateModelOutput({ action: "HOLD", rationale: "wait", confidence: 0.5, brokerUrl: "https://bad" }), /unknown_model_output_field/);
});
test("rejects malformed JSON rather than attempting repair", () => {
  assert.throws(() => parseModelOutput("```json\n{}\n```"), /ai_provider_invalid_json/);
});
test("requires close quantity for partial close", () => {
  assert.throws(() => validateModelOutput({ action: "PARTIAL_CLOSE", rationale: "reduce exposure", confidence: 0.7 }), /model_close_units_required/);
});

test("accepts explicit NO_TRADE without execution parameters", () => {
  const result = validateModelOutput({ action: "NO_TRADE", rationale: "No qualified setup", confidence: 0.9 });
  assert.equal(result.action, "NO_TRADE");
});
test("requires an explicit reduction quantity for REDUCE_RISK", () => {
  assert.throws(() => validateModelOutput({ action: "REDUCE_RISK", rationale: "Reduce exposure", confidence: 0.8 }), /model_reduce_risk_units_required/);
});
test("rejects execution fields that do not belong to the selected action", () => {
  assert.throws(() => validateModelOutput({ action: "HOLD", rationale: "Maintain", confidence: 0.8, stopLoss: 1.07 }), /model_stop_loss_not_applicable/);
});
test("rejects risk percentage on a position-management decision", () => {
  assert.throws(() => validateModelOutput({ action: "CLOSE_POSITION", rationale: "Exit", confidence: 0.8, riskPercent: 0.5 }), /model_risk_percent_only_valid_for_open/);
});
