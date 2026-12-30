"use strict";
class MemoryStore {
  constructor(db, { canWriteNonCritical = async () => true } = {}) { if (!db) throw new Error("database_adapter_required"); this.db = db; this.canWriteNonCritical = canWriteNonCritical; }
  async #allowNonCriticalWrite() { try { return await this.canWriteNonCritical() === true; } catch (_) { return false; } }
  async migrate() {
    await this.db.exec(`CREATE TABLE IF NOT EXISTS ai_core_observations (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, entity_id TEXT, payload TEXT NOT NULL, content_hash TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_ai_core_obs_kind_time ON ai_core_observations(kind, created_at);
      CREATE TABLE IF NOT EXISTS ai_core_decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, decision_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ai_core_approvals (id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE, decision_id TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, approver TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_ai_core_approvals_status ON ai_core_approvals(status);
      CREATE TABLE IF NOT EXISTS ai_core_agent_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_ai_core_agent_runs_created ON ai_core_agent_runs(created_at);
      CREATE TABLE IF NOT EXISTS ai_core_trade_experiences (id INTEGER PRIMARY KEY AUTOINCREMENT, source_event_row_id BIGINT NOT NULL UNIQUE, source_event_id TEXT NOT NULL UNIQUE, event_type TEXT NOT NULL, signal_id TEXT, symbol TEXT, occurred_at TEXT, payload TEXT NOT NULL, content_hash TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_ai_core_experience_time ON ai_core_trade_experiences(occurred_at);
      CREATE INDEX IF NOT EXISTS idx_ai_core_experience_symbol ON ai_core_trade_experiences(symbol, event_type);
      CREATE TABLE IF NOT EXISTS ai_core_learning_revisions (id INTEGER PRIMARY KEY AUTOINCREMENT, revision_id TEXT NOT NULL UNIQUE, schema_version INTEGER NOT NULL, source_max_observation_id BIGINT NOT NULL, observation_count BIGINT NOT NULL, manifest TEXT NOT NULL, manifest_hash TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_ai_core_learning_revision_created ON ai_core_learning_revisions(created_at);`);
  }
  async appendObservation(kind, entityId, payload, hash) {
    if (!(await this.#allowNonCriticalWrite())) return { stored: false, reason: "storage_budget_blocked" };
    const now = new Date().toISOString();
    await this.db.run("INSERT INTO ai_core_observations (kind, entity_id, payload, content_hash, created_at) VALUES (?, ?, ?, ?, ?)", kind, entityId || null, JSON.stringify(payload), hash, now);
    return { kind, entityId: entityId || null, contentHash: hash, createdAt: now };
  }
  async saveDecision(decision) { await this.db.run("INSERT INTO ai_core_decisions (decision_id, payload, created_at) VALUES (?, ?, ?)", decision.decisionId, JSON.stringify(decision), decision.createdAt); }
  async saveApproval(request) { await this.db.run("INSERT INTO ai_core_approvals (request_id, decision_id, payload, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)", request.requestId, request.decisionId, JSON.stringify(request), request.status, request.createdAt, request.expiresAt); }
  async getApproval(id) { const row = await this.db.get("SELECT payload, status FROM ai_core_approvals WHERE request_id = ?", id); if (!row) return null; const item = JSON.parse(row.payload); item.status = row.status; return item; }
  async updateApproval(id, status, approver) { await this.db.run("UPDATE ai_core_approvals SET status = ?, approver = ? WHERE request_id = ? AND status = 'PENDING'", status, approver, id); }
  async saveAgentRun(record) { if (!(await this.#allowNonCriticalWrite())) return { stored: false, reason: "storage_budget_blocked" }; await this.db.run("INSERT INTO ai_core_agent_runs (run_id, payload, created_at) VALUES (?, ?, ?)", record.runId, JSON.stringify(record), record.createdAt); }
  async getRecentObservations({ kind = null, limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 20));
    const rows = kind
      ? await this.db.all("SELECT kind, entity_id, payload, content_hash, created_at FROM ai_core_observations WHERE kind = ? ORDER BY id DESC LIMIT ?", kind, safeLimit)
      : await this.db.all("SELECT kind, entity_id, payload, content_hash, created_at FROM ai_core_observations ORDER BY id DESC LIMIT ?", safeLimit);
    return rows.map(row => ({ kind: row.kind, entityId: row.entity_id, payload: JSON.parse(row.payload), contentHash: row.content_hash, createdAt: row.created_at }));
  }
  /**
   * Build an immutable, deterministic learning manifest over observations.
   * This is intentionally consolidation-only: no source rows are deleted.
   * Trade experiences, decisions, approvals, command ledger and recovery data
   * are outside this operation and remain untouched.
   */
  async createLearningRevision({ revisionId } = {}) {
    const id = typeof revisionId === "string" && revisionId.trim()
      ? revisionId.trim()
      : `learning-${new Date().toISOString().replace(/[-:.TZ]/g, "")}`;
    const execute = async tx => {
      const existing = await tx.get("SELECT revision_id, schema_version, source_max_observation_id, observation_count, manifest, manifest_hash, created_at FROM ai_core_learning_revisions WHERE revision_id = ?", id);
      if (existing) return { created: false, revision: this.#mapLearningRevision(existing) };
      const rows = await tx.all("SELECT id, kind, entity_id, content_hash, created_at FROM ai_core_observations ORDER BY id ASC");
      const groups = new Map();
      for (const row of rows) {
        const key = String(row.kind || "unknown");
        const group = groups.get(key) || { kind: key, count: 0, firstObservedAt: row.created_at, lastObservedAt: row.created_at, sourceMaxId: 0, entityCount: 0, hashes: [] };
        group.count += 1;
        group.lastObservedAt = row.created_at;
        group.sourceMaxId = Math.max(group.sourceMaxId, Number(row.id) || 0);
        if (row.entity_id) group.entityCount += 1;
        group.hashes.push(String(row.content_hash || ""));
        groups.set(key, group);
      }
      const crypto = require("node:crypto");
      const manifest = {
        schemaVersion: 1,
        source: "ai_core_observations",
        observationCount: rows.length,
        sourceMaxObservationId: rows.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0),
        groups: [...groups.values()].map(group => ({
          kind: group.kind, count: group.count, firstObservedAt: group.firstObservedAt,
          lastObservedAt: group.lastObservedAt, sourceMaxId: group.sourceMaxId,
          entityCount: group.entityCount,
          contentHash: crypto.createHash("sha256").update(group.hashes.join("\n")).digest("hex"),
        })).sort((a, b) => a.kind.localeCompare(b.kind)),
        retention: { sourceRowsDeleted: false, tradeExperiencesDeleted: false },
      };
      const serialized = JSON.stringify(manifest);
      const manifestHash = crypto.createHash("sha256").update(serialized).digest("hex");
      const createdAt = new Date().toISOString();
      await tx.run("INSERT INTO ai_core_learning_revisions (revision_id, schema_version, source_max_observation_id, observation_count, manifest, manifest_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", id, 1, manifest.sourceMaxObservationId, manifest.observationCount, serialized, manifestHash, createdAt);
      return { created: true, revision: { revisionId: id, schemaVersion: 1, sourceMaxObservationId: manifest.sourceMaxObservationId, observationCount: manifest.observationCount, manifest, manifestHash, createdAt } };
    };
    return typeof this.db.transaction === "function" ? this.db.transaction(execute) : execute(this.db);
  }
  #mapLearningRevision(row) {
    return { revisionId: row.revision_id, schemaVersion: Number(row.schema_version), sourceMaxObservationId: Number(row.source_max_observation_id), observationCount: Number(row.observation_count), manifest: JSON.parse(row.manifest), manifestHash: row.manifest_hash, createdAt: row.created_at };
  }
  async getLatestLearningRevision() {
    const row = await this.db.get("SELECT revision_id, schema_version, source_max_observation_id, observation_count, manifest, manifest_hash, created_at FROM ai_core_learning_revisions ORDER BY id DESC LIMIT 1");
    return row ? this.#mapLearningRevision(row) : null;
  }
  async getLatestTradeExperienceSourceRowId() {
    const row = await this.db.get("SELECT MAX(source_event_row_id) AS source_event_row_id FROM ai_core_trade_experiences");
    return Number(row?.source_event_row_id || 0);
  }
  async recordTradeExperience(event) {
    if (!(await this.#allowNonCriticalWrite())) return { inserted: false, skipped: true, reason: "storage_budget_blocked", sourceEventId: event.sourceEventId };
    const now = new Date().toISOString();
    const result = await this.db.run("INSERT INTO ai_core_trade_experiences (source_event_row_id, source_event_id, event_type, signal_id, symbol, occurred_at, payload, content_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source_event_id) DO NOTHING", event.sourceEventRowId, event.sourceEventId, event.eventType, event.signalId || null, event.symbol || null, event.occurredAt || null, JSON.stringify(event.payload), event.contentHash, now);
    return { inserted: Number(result?.changes || 0) > 0, sourceEventId: event.sourceEventId };
  }
  async getTradeExperiencesForAnalysis({ symbol = null, limit = 1000 } = {}) {
    const safeLimit = Math.max(1, Math.min(5000, Number.isInteger(limit) ? limit : 1000));
    const rows = symbol
      ? await this.db.all("SELECT source_event_id, event_type, signal_id, symbol, occurred_at, payload, content_hash, created_at FROM ai_core_trade_experiences WHERE symbol = ? ORDER BY id DESC LIMIT ?", symbol, safeLimit)
      : await this.db.all("SELECT source_event_id, event_type, signal_id, symbol, occurred_at, payload, content_hash, created_at FROM ai_core_trade_experiences ORDER BY id DESC LIMIT ?", safeLimit);
    return rows.reverse().map(row => ({ sourceEventId: row.source_event_id, eventType: row.event_type, signalId: row.signal_id, symbol: row.symbol, occurredAt: row.occurred_at, payload: JSON.parse(row.payload), contentHash: row.content_hash, createdAt: row.created_at }));
  }
  async getRecentTradeExperiences({ symbol = null, limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 50));
    const rows = symbol
      ? await this.db.all("SELECT source_event_id, event_type, signal_id, symbol, occurred_at, payload, content_hash, created_at FROM ai_core_trade_experiences WHERE symbol = ? ORDER BY id DESC LIMIT ?", symbol, safeLimit)
      : await this.db.all("SELECT source_event_id, event_type, signal_id, symbol, occurred_at, payload, content_hash, created_at FROM ai_core_trade_experiences ORDER BY id DESC LIMIT ?", safeLimit);
    return rows.map(row => ({ sourceEventId: row.source_event_id, eventType: row.event_type, signalId: row.signal_id, symbol: row.symbol, occurredAt: row.occurred_at, payload: JSON.parse(row.payload), contentHash: row.content_hash, createdAt: row.created_at }));
  }
  async getStats() { const [observations, decisions, pending, agentRuns, experiences] = await Promise.all([this.db.get("SELECT COUNT(*) AS count FROM ai_core_observations"), this.db.get("SELECT COUNT(*) AS count FROM ai_core_decisions"), this.db.get("SELECT COUNT(*) AS count FROM ai_core_approvals WHERE status = 'PENDING'"), this.db.get("SELECT COUNT(*) AS count FROM ai_core_agent_runs"), this.db.get("SELECT COUNT(*) AS count FROM ai_core_trade_experiences")]); return { observations: Number(observations?.count || 0), decisions: Number(decisions?.count || 0), pendingApprovals: Number(pending?.count || 0), agentRuns: Number(agentRuns?.count || 0), tradeExperiences: Number(experiences?.count || 0) }; }
}
module.exports = { MemoryStore };
