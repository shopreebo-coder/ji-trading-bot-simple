"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAlertService, normalizeAlert, createAlertRateLimiter, PRIORITY } = require("../alerts");

const sample = {
  type: "CRITICAL",
  source: "AI Core",
  title: "Storage threshold reached",
  description: "Optional telemetry writes are paused.",
  cause: "Storage usage exceeded the critical threshold.",
  consequences: "Non-critical records may not be saved.",
  recommendation: "Review storage usage before resuming optional writes.",
};

test("normalizes supported alert types and approval requirement", () => {
  const alert = normalizeAlert({ ...sample, type: "approval" }, () => new Date("2026-12-12T10:00:00.000Z"));
  assert.equal(alert.type, "APPROVAL");
  assert.equal(alert.requiresApproval, true);
  assert.equal(alert.timestamp, "2026-12-12T10:00:00.000Z");
});

test("rejects invalid types and missing required fields", () => {
  assert.throws(() => normalizeAlert({ ...sample, type: "TRADE" }, () => new Date()), { code: "INVALID_ALERT" });
  assert.throws(() => normalizeAlert({ ...sample, title: "" }, () => new Date()), { code: "INVALID_ALERT" });
});

test("stores alert and sends authenticated ntfy request with severity priority", async () => {
  const events = [];
  let request;
  const service = createAlertService({
    logEvent: async event => { events.push(event); return true; },
    httpClient: { post: async (...args) => { request = args; return { status: 200 }; } },
    env: { NTFY_TOPIC: "random_topic_name_123456789", NTFY_TOKEN: "secret", NTFY_BASE_URL: "https://ntfy.sh" },
    now: () => new Date("2026-12-12T10:00:00.000Z"),
  });
  const result = await service.sendAlert(sample);
  assert.equal(result.ok, true);
  assert.equal(result.delivered, true);
  assert.equal(events[0].type, "ai_alert");
  assert.ok(events[0].alertId);
  assert.equal(events[1].type, "ai_alert_delivery");
  assert.match(request[0], /ntfy\.sh\/random_topic_name_123456789$/);
  assert.equal(request[2].headers.Authorization, "Bearer secret");
  assert.equal(request[2].headers.Priority, String(PRIORITY.CRITICAL));
  assert.match(request[1], /USER APPROVAL REQUIRED|Storage usage exceeded/);
});

test("keeps alert history when ntfy is not configured", async () => {
  const events = [];
  const service = createAlertService({
    logEvent: async event => { events.push(event); return true; },
    httpClient: { post: async () => { throw new Error("must not call"); } },
    env: {},
  });
  const result = await service.sendAlert(sample);
  assert.equal(result.stored, true);
  assert.equal(result.delivered, false);
  assert.equal(result.reason, "ntfy_not_configured");
  assert.equal(events.length, 2);
  assert.equal(events[1].reason, "ntfy_not_configured");
});

test("does not send to an invalid topic or non-HTTPS endpoint", async () => {
  let calls = 0;
  const base = {
    logEvent: async () => true,
    httpClient: { post: async () => { calls++; } },
  };
  const invalidTopic = await createAlertService({ ...base, env: { NTFY_TOPIC: "short", NTFY_TOKEN: "x" } }).sendAlert(sample);
  const insecureUrl = await createAlertService({ ...base, env: { NTFY_TOPIC: "random_topic_name_123456789", NTFY_TOKEN: "x", NTFY_BASE_URL: "http://ntfy.sh" } }).sendAlert(sample);
  assert.equal(invalidTopic.reason, "invalid_ntfy_topic");
  assert.equal(insecureUrl.reason, "invalid_ntfy_base_url");
  assert.equal(calls, 0);
});

test("records network failure without losing the alert", async () => {
  const events = [];
  const service = createAlertService({
    logEvent: async event => { events.push(event); return true; },
    httpClient: { post: async () => { throw new Error("timeout"); } },
    env: { NTFY_TOPIC: "random_topic_name_123456789", NTFY_TOKEN: "secret" },
  });
  const result = await service.sendAlert(sample);
  assert.equal(result.stored, true);
  assert.equal(result.delivered, false);
  assert.equal(result.reason, "ntfy_delivery_failed");
  assert.equal(events[0].type, "ai_alert");
  assert.equal(events[1].delivered, false);
});

test("does not send when persistent history write fails", async () => {
  let calls = 0;
  const service = createAlertService({
    logEvent: async () => false,
    httpClient: { post: async () => { calls++; } },
    env: { NTFY_TOPIC: "random_topic_name_123456789", NTFY_TOKEN: "secret" },
  });
  const result = await service.sendAlert(sample);
  assert.equal(result.reason, "history_write_failed");
  assert.equal(calls, 0);
});

test("rate limiter rejects excess requests per client and resets its window", () => {
  let time = 1000;
  const allow = createAlertRateLimiter({ maxRequests: 2, windowMs: 60000, now: () => time });
  assert.equal(allow("phone"), true);
  assert.equal(allow("phone"), true);
  assert.equal(allow("phone"), false);
  assert.equal(allow("other-phone"), true);
  time += 60000;
  assert.equal(allow("phone"), true);
});
