"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { MemoryStore } = require("../memory/store");

test("AI CORE memory migrations and writes work with SQLite adapter contract", async () => {
  const raw = new DatabaseSync(":memory:");
  const db = {
    async exec(sql) { raw.exec(sql); },
    async all(sql, ...params) { return raw.prepare(sql).all(...params); },
    async get(sql, ...params) { return raw.prepare(sql).get(...params) ?? null; },
    async run(sql, ...params) { const r = raw.prepare(sql).run(...params); return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) }; },
    async transaction(work) {
      raw.exec("BEGIN IMMEDIATE");
      const tx = {
        async all(sql, ...params) { return raw.prepare(sql).all(...params); },
        async get(sql, ...params) { return raw.prepare(sql).get(...params) ?? null; },
        async run(sql, ...params) { const r = raw.prepare(sql).run(...params); return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) }; },
      };
      try { const result = await work(tx); raw.exec("COMMIT"); return result; }
      catch (error) { raw.exec("ROLLBACK"); throw error; }
    }
  };
  const store = new MemoryStore(db);
  await store.migrate();
  await store.appendObservation("trade", "signal-1", { profitPips: 4 }, "hash-1");
  await store.saveDecision({ decisionId: "decision-1", createdAt: new Date().toISOString(), action: "HOLD" });
  await store.saveApproval({ requestId: "approval-1", decisionId: "decision-1", status: "PENDING", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now()+30000).toISOString() });
  await store.saveAgentRun({ runId: "run-1", createdAt: new Date().toISOString(), finalText: "read-only" });
  const experience = { sourceEventRowId: 101, sourceEventId: "forex-engine:101", eventType: "trade_close", signalId: "signal-1", symbol: "EUR_USD", occurredAt: new Date().toISOString(), payload: { realizedProfitPips: 3.1, mfe: 8.2, mae: -0.5 }, contentHash: "experience-hash" };
  assert.equal((await store.recordTradeExperience(experience)).inserted, true);
  assert.equal((await store.recordTradeExperience(experience)).inserted, false);
  assert.equal((await store.getRecentTradeExperiences({ limit: 10 })).length, 1);
  assert.equal((await store.getRecentObservations({ kind: "trade", limit: 5 })).length, 1);
  assert.equal((await store.getApproval("approval-1")).status, "PENDING");
  assert.deepEqual(await store.getStats(), { observations: 1, decisions: 1, pendingApprovals: 1, agentRuns: 1, tradeExperiences: 1 });
  const revision = await store.createLearningRevision({ revisionId: "revision-1" });
  assert.equal(revision.created, true);
  assert.equal(revision.revision.observationCount, 1);
  assert.equal(revision.revision.manifest.groups[0].kind, "trade");
  assert.equal(revision.revision.manifest.retention.sourceRowsDeleted, false);
  assert.equal((await store.createLearningRevision({ revisionId: "revision-1" })).created, false);
  assert.equal((await store.getStats()).observations, 1, "consolidation must preserve source observations");
  assert.equal((await store.getStats()).tradeExperiences, 1, "consolidation must preserve trade evidence");
  assert.equal((await store.getLatestLearningRevision()).manifestHash, revision.revision.manifestHash);
  raw.close();
});
