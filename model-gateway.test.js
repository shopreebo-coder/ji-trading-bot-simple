"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { ModelGateway } = require("../core/model-gateway");

test("Gemini environment variables configure the OpenAI-compatible endpoint", () => {
  const gateway = new ModelGateway({ GEMINI_API_KEY: "test-key", GEMINI_MODEL: "test-model" });
  assert.equal(gateway.baseUrl, "https://generativelanguage.googleapis.com/v1beta/openai");
  assert.equal(gateway.apiKey, "test-key");
  assert.equal(gateway.model, "test-model");
  assert.equal(gateway.isConfigured(), true);
});

test("explicit AI provider settings take precedence over Gemini aliases", () => {
  const gateway = new ModelGateway({
    AI_BASE_URL: "https://example.invalid/v1",
    AI_API_KEY: "override-key",
    AI_MODEL: "override-model",
    GEMINI_API_KEY: "gemini-key",
    GEMINI_MODEL: "gemini-model",
  });
  assert.equal(gateway.baseUrl, "https://example.invalid/v1");
  assert.equal(gateway.apiKey, "override-key");
  assert.equal(gateway.model, "override-model");
});
