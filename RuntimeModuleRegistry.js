"use strict";

const {
  ensureRuntimeDefaults,
  setRuntimeEnabled,
} = require("../runtime-control");

/**
 * Runtime lifecycle registry.
 *
 * A definition with a lifecycle adapter is started/stopped in this process.
 * A definition without one is still represented in the registry, but its
 * runtime state is controlled by the cross-process runtime-control channel
 * (used by shadowlab.js). Protected modules are intentionally non-toggleable.
 */
class RuntimeModuleRegistry {
  constructor({ logger = console, db = null } = {}) {
    this.log = logger;
    this.db = db;
    this._definitions = new Map();
    this._started = false;
  }

  register({
    id,
    enabled = true,
    toggleable = true,
    lifecycle = null,
    control = false,
    forceDisabled = false,
    reason = null,
  }) {
    if (!id) throw new Error("RuntimeModuleRegistry: module id is required");
    this._definitions.set(id, {
      id,
      initialEnabled: !!enabled,
      runtimeEnabled: !!enabled,
      toggleable: !!toggleable,
      lifecycle,
      control: !!control,
      forceDisabled: !!forceDisabled,
      protectedReason: reason,
      lastChangedAt: null,
      transition: null,
    });
    return this;
  }

  async startInitial() {
    const defaults = {};
    for (const def of this._definitions.values()) {
      if (def.control) defaults[def.id] = def.forceDisabled ? false : def.initialEnabled;
    }
    let persisted = {};
    if (this.db) {
      await this.db.exec(`CREATE TABLE IF NOT EXISTS runtime_module_settings (
        module_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      const rows = await this.db.all("SELECT module_id, enabled FROM runtime_module_settings");
      for (const row of rows) persisted[row.module_id] = Number(row.enabled) === 1;
    }
    const effectiveDefaults = { ...defaults };
    for (const [id, enabled] of Object.entries(persisted)) effectiveDefaults[id] = enabled;
    if (Object.keys(effectiveDefaults).length) ensureRuntimeDefaults(effectiveDefaults);

    for (const def of this._definitions.values()) {
      def.runtimeEnabled = def.forceDisabled
        ? false
        : Object.prototype.hasOwnProperty.call(persisted, def.id)
          ? persisted[def.id] : def.initialEnabled;
      if (def.runtimeEnabled && def.lifecycle && typeof def.lifecycle.start === "function") {
        try {
          await def.lifecycle.start();
        } catch (error) {
          def.runtimeEnabled = false;
          this.log.error?.(`[RUNTIME] ${def.id} start failed: ${error.message}`);
          throw error;
        }
      }
    }
    this._started = true;
    return this;
  }

  async setEnabled(id, enabled) {
    const def = this._definitions.get(id);
    if (!def) {
      const error = new Error(`Unknown runtime module: ${id}`);
      error.code = "UNKNOWN_MODULE";
      throw error;
    }
    if (!def.toggleable) {
      const error = new Error(def.protectedReason || `${id} is protected and cannot be toggled at runtime`);
      error.code = "PROTECTED_MODULE";
      throw error;
    }

    const next = !!enabled;
    if (next === def.runtimeEnabled) return this.getStatus(id);
    def.transition = next ? "starting" : "stopping";
    let result;
    let lifecycleChanged = false;
    try {
      // Apply the process-local lifecycle first, but do not publish the
      // cross-process control flag until durable persistence succeeds.
      if (def.lifecycle) {
        const method = next ? def.lifecycle.start : def.lifecycle.stop;
        if (typeof method !== "function") throw new Error(`${id} has no ${next ? "start" : "stop"} lifecycle`);
        await method.call(def.lifecycle);
        lifecycleChanged = true;
      }
      if (this.db) {
        await this.db.run(`INSERT INTO runtime_module_settings (module_id, enabled, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(module_id) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at
          RETURNING module_id`,
          id, next ? 1 : 0, new Date().toISOString());
      }
      if (def.control) setRuntimeEnabled(def.id, next);
      def.runtimeEnabled = next;
      def.lastChangedAt = new Date().toISOString();
      result = this.getStatus(id);
    } catch (error) {
      // A failed durable write must not leave the module running in a state
      // that the database will forget on restart. Restore the previous state.
      if (lifecycleChanged && def.lifecycle) {
        try {
          const rollback = next ? def.lifecycle.stop : def.lifecycle.start;
          if (typeof rollback === "function") await rollback.call(def.lifecycle);
        } catch (rollbackError) {
          this.log.error?.(`[RUNTIME] ${id} lifecycle rollback failed: ${rollbackError.message}`);
          error.rollbackError = rollbackError;
        }
      }
      throw error;
    } finally {
      def.transition = null;
    }
    return { ...result, transition: null };
  }

  getStatus(id) {
    const def = this._definitions.get(id);
    if (!def) return null;
    return {
      id: def.id,
      runtimeEnabled: def.runtimeEnabled,
      toggleable: def.toggleable,
      transition: def.transition,
      lastChangedAt: def.lastChangedAt,
      toggleReason: def.toggleable ? null : (def.protectedReason || "Protected module"),
    };
  }

  getAll() {
    return [...this._definitions.keys()].map((id) => this.getStatus(id));
  }

  async stopAll() {
    for (const def of [...this._definitions.values()].reverse()) {
      if (!def.runtimeEnabled || !def.lifecycle || typeof def.lifecycle.stop !== "function") continue;
      try {
        await def.lifecycle.stop();
      } catch (error) {
        this.log.error?.(`[RUNTIME] ${def.id} stop failed: ${error.message}`);
      }
      def.runtimeEnabled = false;
    }
    this._started = false;
  }
}

module.exports = { RuntimeModuleRegistry };