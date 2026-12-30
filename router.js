"use strict";
const crypto = require("node:crypto");

function createAICoreRouter({ service, store, agent, approvalGate, token = process.env.AI_CORE_INTERNAL_TOKEN, rateLimit = 60, windowMs = 60_000, replayTtlMs = 5 * 60_000 }) {
  if (!token || Buffer.byteLength(token) < 32) throw new Error("AI_CORE_INTERNAL_TOKEN_must_be_at_least_32_bytes");
  // Express is required only when an HTTP router is actually requested. This
  // keeps the central reasoning core composable in tests and non-HTTP hosts.
  const express = require("express");
  const router = express.Router();
  const hits = new Map();
  const seen = new Map();
  router.use(express.json({ limit: "32kb", strict: true }));
  router.use((req, res, next) => {
    const supplied = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const a = Buffer.from(supplied), b = Buffer.from(token);
    if (!supplied || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ ok: false, error: "unauthorized" });
    const now = Date.now();
    for (const [key, value] of hits) if (value.start + windowMs <= now) hits.delete(key);
    const key = req.ip || req.socket?.remoteAddress || "unknown";
    const bucket = hits.get(key) || { start: now, count: 0 };
    if (bucket.count >= rateLimit) return res.status(429).json({ ok: false, error: "rate_limit_exceeded", retryAfterMs: Math.max(0, bucket.start + windowMs - now) });
    bucket.count++; hits.set(key, bucket);
    const requestId = String(req.headers["x-request-id"] || "");
    if (req.method !== "GET") {
      if (!/^[A-Za-z0-9._:-]{12,128}$/.test(requestId)) return res.status(400).json({ ok: false, error: "valid_x_request_id_required" });
      for (const [id, expiry] of seen) if (expiry <= now) seen.delete(id);
      if (seen.has(requestId)) return res.status(409).json({ ok: false, error: "duplicate_request" });
      seen.set(requestId, now + replayTtlMs);
    }
    next();
  });
  const bodyObject = (req, res, next) => { if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) return res.status(400).json({ ok: false, error: "json_object_required" }); next(); };
  router.use(bodyObject);
  router.post("/agent/run", async (req, res) => { try { if (!agent) return res.status(503).json({ ok: false, error: "agent_unavailable" }); if (typeof req.body.task !== "string" || !req.body.task.trim() || req.body.task.length > 8000) return res.status(400).json({ ok: false, error: "valid_task_required" }); const result = await agent.run({ task: req.body.task, context: req.body.context || {}, conversationId: req.body.conversationId || null }); res.json({ ok: true, result, executionTriggered: false }); } catch (e) { res.status(400).json({ ok: false, error: e.message }); } });
  router.get("/status", async (_req, res) => res.json({ ok: true, component: "FOREX_AI_CORE", mode: "authenticated_agent_control_plane", tradingAuthority: "central_live_runtime", stats: await store.getStats() }));
  router.post("/observe/market", async (req, res) => { try { res.json({ ok: true, observation: await service.observeMarket(req.body) }); } catch (e) { res.status(400).json({ ok: false, error: e.message }); } });
  router.post("/observe/position", async (req, res) => { try { res.json({ ok: true, analysis: await service.observePosition(req.body.position, req.body.market || null) }); } catch (e) { res.status(400).json({ ok: false, error: e.message }); } });
  router.post("/decide", async (req, res) => { try { const decision = await service.decide(req.body); res.json({ ok: true, decision, executionTriggered: false }); } catch (e) { res.status(400).json({ ok: false, error: e.message }); } });
  router.post("/approvals", async (req, res) => { try { const approval = await approvalGate.request(req.body.decision, req.body.parameters || {}); res.status(201).json({ ok: true, approval, executionTriggered: false }); } catch (e) { res.status(400).json({ ok: false, error: e.message }); } });
  router.post("/approvals/:id/resolve", async (req, res) => { try { if (typeof req.body.approved !== "boolean") return res.status(400).json({ ok: false, error: "approved_boolean_required" }); const result = await approvalGate.resolve(req.params.id, req.body.approved, "authenticated-human"); res.json({ ok: true, result, executionTriggered: false }); } catch (e) { res.status(400).json({ ok: false, error: e.message }); } });
  return router;
}
module.exports = { createAICoreRouter };
