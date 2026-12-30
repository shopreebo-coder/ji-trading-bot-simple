"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { MemoryStore } = require("../memory/store");
const { createToolRegistry } = require("../agent/tool-registry");

test("memory store creates only ai_core tables and persists agent runs", async () => {
  const sql = []; const rows = [];
  const db = {
    async exec(statement) { sql.push(statement); },
    async run(statement, ...params) { rows.push({ statement, params }); return { changes: 1 }; },
    async get(statement) { return { count: 0 }; },
    async all(statement, ...params) { return rows.filter(r => r.statement.startsWith("INSERT INTO ai_core_observations")).slice(-params.at(-1)).map(r => ({ kind: r.params[0], entity_id: r.params[1], payload: r.params[2], content_hash: r.params[3], created_at: r.params[4] })); }
  };
  const store = new MemoryStore(db); await store.migrate();
  assert.match(sql[0], /ai_core_observations/);
  assert.doesNotMatch(sql[0], /DROP TABLE|ALTER TABLE (?!ai_core_)/i);
  const run = { runId: "run-1", createdAt: new Date().toISOString(), finalText: "analysis", toolTrace: [] };
  await store.saveAgentRun(run);
  assert.equal(rows.at(-1).statement.includes("ai_core_agent_runs"), true);
});

test("memory retrieval tool is read-only and uses bounded limits", async () => {
  let requested;
  const store = { async getRecentObservations(args) { requested = args; return [{ kind: "trade", payload: { result: "observed" } }]; } };
  const tools = createToolRegistry({ store });
  const result = await tools.invoke("retrieve_memory", { kind: "trade", limit: 10 });
  assert.equal(requested.kind, "trade");
  assert.equal(requested.limit, 10);
  assert.equal(result.observations[0].payload.result, "observed");
});


test("3 GiB budget pauses non-critical memory writes but preserves durable decisions", async () => {
  const writes = [];
  const db = {
    async exec() {},
    async run(statement, ...params) { writes.push({ statement, params }); return { changes: 1 }; },
    async get() { return { count: 0 }; },
    async all() { return []; },
  };
  const store = new MemoryStore(db, { canWriteNonCritical: async () => false });
  await store.migrate();
  const observation = await store.appendObservation("market", "EUR_USD", { bid: 1 }, "hash");
  const experience = await store.recordTradeExperience({ sourceEventId: "event-1" });
  const run = await store.saveAgentRun({ runId: "run-1", createdAt: new Date().toISOString() });
  await store.saveDecision({ decisionId: "decision-1", createdAt: new Date().toISOString() });
  assert.deepEqual(observation, { stored: false, reason: "storage_budget_blocked" });
  assert.equal(experience.skipped, true);
  assert.equal(run.reason, "storage_budget_blocked");
  assert.equal(writes.length, 1);
  assert.match(writes[0].statement, /ai_core_decisions/);
});
