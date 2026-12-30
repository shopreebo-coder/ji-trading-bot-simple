"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStorageBudgetMonitor, DEFAULT_LIMIT_BYTES, classifyUsage } = require("../storage-budget");

function sqliteMonitor(usedBytes, totalBytes = DEFAULT_LIMIT_BYTES) {
  return createStorageBudgetMonitor({
    db: { get: async () => null }, dbPath: "/data/events.db", dataDir: "/data",
    stat: file => ({ isFile: () => true, size: file.endsWith("-wal") ? 20 : 100 }),
    readdir: () => ["events_backup_2026-01-01.db"],
    statfs: () => ({ bsize: 1, blocks: totalBytes, bfree: totalBytes - Math.ceil(usedBytes) }),
  });
}

test("3 GiB data budget uses warning, critical and hard-limit thresholds", () => {
  assert.equal(DEFAULT_LIMIT_BYTES, 3 * 1024 * 1024 * 1024);
  assert.equal(classifyUsage(1, DEFAULT_LIMIT_BYTES), "NORMAL");
  assert.equal(classifyUsage(DEFAULT_LIMIT_BYTES * 0.8, DEFAULT_LIMIT_BYTES), "WARNING");
  assert.equal(classifyUsage(DEFAULT_LIMIT_BYTES * 0.9, DEFAULT_LIMIT_BYTES), "CRITICAL");
  assert.equal(classifyUsage(DEFAULT_LIMIT_BYTES, DEFAULT_LIMIT_BYTES), "LIMIT_REACHED");
  assert.equal(classifyUsage(null, DEFAULT_LIMIT_BYTES), "UNKNOWN");
});

test("PostgreSQL applies the logical 3 GiB cap to current database size and reports physical volume separately", async () => {
  const db = { get: async () => ({ database_bytes: String(DEFAULT_LIMIT_BYTES * 0.82) }), all: async () => [{ table_name: "events", total_bytes: "900000000" }] };
  const result = await createStorageBudgetMonitor({ db, usePg: true }).getUsage();
  assert.equal(result.measurementScope, "current_database_only");
  assert.equal(result.dataUsedBytes, Math.floor(DEFAULT_LIMIT_BYTES * 0.82));
  assert.equal(result.status, "WARNING");
  assert.equal(result.allowNonCriticalWrites, false);
  assert.equal(result.volumeMeasurementAvailable, false);
  assert.equal(result.volumeUsedBytes, null);
  assert.equal(result.automaticDeletion, false);
});

test("PostgreSQL unknown usage fails closed rather than treating missing metrics as zero", async () => {
  const db = { get: async () => ({ database_bytes: null }), all: async () => [] };
  const result = await createStorageBudgetMonitor({ db, usePg: true }).getUsage();
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.allowNonCriticalWrites, false);
});

test("PostgreSQL measurement errors fail closed", async () => {
  const db = { get: async () => { throw new Error("database unavailable"); }, all: async () => [] };
  const result = await createStorageBudgetMonitor({ db, usePg: true }).getUsage();
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.measurementError, "database unavailable");
  assert.equal(result.allowNonCriticalWrites, false);
});

test("SQLite measures the filesystem containing DATA_DIR and respects smaller filesystem capacity", async () => {
  const result = await sqliteMonitor(900, 1000).getUsage();
  assert.equal(result.dataUsedBytes, 900);
  assert.equal(result.limitBytes, 1000);
  assert.equal(result.status, "CRITICAL");
  assert.equal(result.usedPercent, 90);
});

test("SQLite missing filesystem measurement is UNKNOWN, not a false NORMAL", async () => {
  const result = await createStorageBudgetMonitor({
    db: { get: async () => null }, dbPath: "/data/events.db", dataDir: "/data",
    stat: () => ({ isFile: () => true, size: 100 }), readdir: () => [], statfs: () => { throw new Error("unavailable"); },
  }).getUsage();
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.allowNonCriticalWrites, false);
});
