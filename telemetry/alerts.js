"use strict";

const { randomUUID } = require("crypto");
const defaultHttpClient = {
  async post(url, body, options) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeout || 8000);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: options.headers,
        body,
        signal: controller.signal,
      });
      if (!response.ok) throw new Error("ntfy HTTP " + response.status);
      return response;
    } finally {
      clearTimeout(timeout);
    }
  },
};

const ALERT_TYPES = Object.freeze([
  "INFO",
  "WARNING",
  "CRITICAL",
  "REPORT",
  "RECOMMENDATION",
  "APPROVAL",
]);

const PRIORITY = Object.freeze({
  INFO: 2,
  REPORT: 2,
  RECOMMENDATION: 3,
  APPROVAL: 3,
  WARNING: 4,
  CRITICAL: 5,
});

function requiredText(value, field, maxLength) {
  if (typeof value !== "string" || !value.trim()) {
    const error = new Error(field + " is required");
    error.code = "INVALID_ALERT";
    throw error;
  }
  const clean = value.trim();
  if (clean.length > maxLength) {
    const error = new Error(field + " exceeds " + maxLength + " characters");
    error.code = "INVALID_ALERT";
    throw error;
  }
  return clean;
}

function normalizeAlert(input, now) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    const error = new Error("Alert body must be an object");
    error.code = "INVALID_ALERT";
    throw error;
  }
  const type = String(input.type || "").toUpperCase();
  if (!ALERT_TYPES.includes(type)) {
    const error = new Error("Unsupported alert type");
    error.code = "INVALID_ALERT";
    throw error;
  }
  return {
    alertId: randomUUID(),
    type,
    timestamp: now().toISOString(),
    source: requiredText(input.source, "source", 80),
    title: requiredText(input.title, "title", 100),
    description: requiredText(input.description, "description", 1200),
    cause: typeof input.cause === "string" ? input.cause.trim().slice(0, 600) : "",
    consequences: typeof input.consequences === "string" ? input.consequences.trim().slice(0, 600) : "",
    recommendation: typeof input.recommendation === "string" ? input.recommendation.trim().slice(0, 800) : "",
    requiresApproval: type === "APPROVAL" || input.requiresApproval === true,
  };
}

function createAlertRateLimiter({ maxRequests = 30, windowMs = 60000, now = () => Date.now() } = {}) {
  const buckets = new Map();
  return function allowRequest(key) {
    const client = String(key || "unknown");
    const timestamp = now();
    const current = buckets.get(client);
    if (!current || timestamp - current.startedAt >= windowMs) {
      buckets.set(client, { startedAt: timestamp, count: 1 });
      if (buckets.size > 500) {
        for (const [entry, bucket] of buckets) {
          if (timestamp - bucket.startedAt >= windowMs) buckets.delete(entry);
        }
      }
      return true;
    }
    if (current.count >= maxRequests) return false;
    current.count += 1;
    return true;
  };
}

function createAlertService({ logEvent, httpClient = defaultHttpClient, env = process.env, now = () => new Date() }) {
  if (typeof logEvent !== "function") throw new TypeError("logEvent dependency is required");

  async function sendAlert(input) {
    const alert = normalizeAlert(input, now);
    const stored = await logEvent({
      type: "ai_alert",
      alertId: alert.alertId,
      alertType: alert.type,
      source: alert.source,
      title: alert.title,
      description: alert.description,
      cause: alert.cause,
      consequences: alert.consequences,
      recommendation: alert.recommendation,
      requiresApproval: alert.requiresApproval,
      timestamp: alert.timestamp,
    });

    if (stored === false) {
      return { ok: false, stored: false, delivered: false, reason: "history_write_failed" };
    }

    async function recordDelivery(delivered, reason, errorMessage) {
      await logEvent({
        type: "ai_alert_delivery",
        alertId: alert.alertId,
        alertType: alert.type,
        source: alert.source,
        title: alert.title,
        delivered,
        reason: reason || null,
        error: errorMessage ? String(errorMessage).slice(0, 240) : null,
        timestamp: now().toISOString(),
      });
    }

    const topic = env.NTFY_TOPIC;
    const token = env.NTFY_TOKEN;
    if (!topic || !token) {
      await recordDelivery(false, "ntfy_not_configured");
      return { ok: false, stored: true, delivered: false, reason: "ntfy_not_configured", alert };
    }

    if (!/^[A-Za-z0-9_-]{16,128}$/.test(topic)) {
      await recordDelivery(false, "invalid_ntfy_topic");
      return { ok: false, stored: true, delivered: false, reason: "invalid_ntfy_topic", alert };
    }

    let baseUrl;
    try {
      baseUrl = new URL(env.NTFY_BASE_URL || "https://ntfy.sh");
      if (baseUrl.protocol !== "https:") throw new Error("HTTPS is required");
    } catch (_) {
      await recordDelivery(false, "invalid_ntfy_base_url");
      return { ok: false, stored: true, delivered: false, reason: "invalid_ntfy_base_url", alert };
    }

    const message = [
      alert.timestamp,
      "Source: " + alert.source,
      alert.description,
      alert.cause ? "Cause: " + alert.cause : "",
      alert.consequences ? "Consequences: " + alert.consequences : "",
      alert.recommendation ? "Recommended action: " + alert.recommendation : "",
      alert.requiresApproval ? "USER APPROVAL REQUIRED — no action has been taken." : "",
    ].filter(Boolean).join("\n");

    try {
      await httpClient.post(
        baseUrl.toString().replace(/\/$/, "") + "/" + encodeURIComponent(topic),
        message,
        {
          timeout: 8000,
          maxBodyLength: 8192,
          headers: {
            Authorization: "Bearer " + token,
            Title: alert.type + ": " + alert.title,
            Priority: String(PRIORITY[alert.type]),
            Tags: alert.type.toLowerCase(),
            "Content-Type": "text/plain; charset=utf-8",
          },
        },
      );
      await recordDelivery(true);
      return { ok: true, stored: true, delivered: true, alert };
    } catch (error) {
      await recordDelivery(false, "ntfy_delivery_failed", error && error.message);
      return { ok: false, stored: true, delivered: false, reason: "ntfy_delivery_failed", alert };
    }
  }

  return { sendAlert };
}

module.exports = { ALERT_TYPES, PRIORITY, normalizeAlert, createAlertRateLimiter, createAlertService };
