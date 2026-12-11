"use strict";
// Storage budget contract tests; no Railway volume or broker is modified.

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createStorageBudgetMonitor,
  DEFAULT_LIMIT_BYTES,
  classifyUsage,
} = require("../storage-budget");

function sqliteMonitorForUsage(usedBytes, totalBytes = DEFAULT_LIMIT_BYTES) {
  const blockSize = 1;
  return createStorageBudgetMonitor({
    db: { get: async () => null },
    dbPath: "/data/events.db",
    dataDir: "/data",
    stat: file => ({ isFile: () => true, size: file.endsWith("-wal") ? 20 : 100 }),
    readdir: () => ["events_backup_2026-01-01.db"],
    statfs: () => ({
      bsize: blockSize,
      blocks: totalBytes,
      bfree: totalBytes - Math.ceil(usedBytes),
    }),
  });
}

test("3GB budget classification uses warning, critical and hard-limit thresholds", () => {
  assert.equal(DEFAULT_LIMIT_BYTES, 3 * 1024 * 1024 * 1024);
  assert.equal(classifyUsage(1, DEFAULT_LIMIT_BYTES), "NORMAL");
  assert.equal(classifyUsage(DEFAULT_LIMIT_BYTES * 0.8, DEFAULT_LIMIT_BYTES), "WARNING");
  assert.equal(classifyUsage(DEFAULT_LIMIT_BYTES * 0.9, DEFAULT_LIMIT_BYTES), "CRITICAL");
  assert.equal(classifyUsage(DEFAULT_LIMIT_BYTES, DEFAULT_LIMIT_BYTES), "LIMIT_REACHED");
  assert.equal(classifyUsage(null, DEFAULT_LIMIT_BYTES), "UNKNOWN");
  assert.equal(classifyUsage(1, 0), "UNKNOWN");
});

test("PostgreSQL reports database size but fails closed without Railway volume usage", async () => {
  const db = {
    get: async () => ({ database_bytes: "1073741824" }),
    all: async () => [{ table_name: "events", total_bytes: "900000000" }],
  };
  const result = await createStorageBudgetMonitor({ db, usePg: true }).getUsage();
  assert.equal(result.backend, "postgres");
  assert.equal(result.measurementScope, "current_database_only");
  assert.equal(result.databaseBytes, 1073741824);
  assert.equal(result.usedBytes, null);
  assert.equal(result.volumeUsedBytes, null);
  assert.equal(result.volumeMeasurementAvailable, false);
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.allowNonCriticalWrites, false);
  assert.equal(result.automaticDeletion, false);
});

test("SQLite reports database files and complete filesystem usage when statfs is available", async () => {
  const result = await createStorageBudgetMonitor({
    db: { get: async () => null },
    dbPath: "/data/events.db",
    dataDir: "/data",
    stat: file => ({ isFile: () => true, size: file.endsWith("-wal") ? 20 : 100 }),
    readdir: () => ["events_backup_2026-01-01.db"],
    statfs: () => ({ bsize: 1, blocks: 5000, bfree: 3000 }),
  }).getUsage();
  assert.equal(result.backend, "sqlite");
  assert.equal(result.measurementScope, "filesystem_containing_data_dir");
  assert.equal(result.databaseBytes, 320);
  assert.equal(result.volumeUsedBytes, 2000);
  assert.equal(result.volumeTotalBytes, 5000);
  assert.equal(result.usedBytes, 2000);
  assert.equal(result.limitBytes, 5000);
  assert.equal(result.volumeMeasurementAvailable, true);
});

test("warning threshold pauses optional writes at 80 percent", async () => {
  const result = await sqliteMonitorForUsage(DEFAULT_LIMIT_BYTES * 0.8).getUsage();
  assert.equal(result.status, "WARNING");
  assert.equal(result.allowNonCriticalWrites, false);
  assert.equal(result.automaticDeletion, false);
});

test("critical storage state blocks non-critical writes but never deletes data", async () => {
  const result = await sqliteMonitorForUsage(DEFAULT_LIMIT_BYTES * 0.95).getUsage();
  assert.equal(result.status, "CRITICAL");
  assert.equal(result.allowNonCriticalWrites, false);
  assert.equal(result.automaticDeletion, false);
});

test("the hard limit blocks writes at or above the effective capacity", async () => {
  const result = await sqliteMonitorForUsage(DEFAULT_LIMIT_BYTES).getUsage();
  assert.equal(result.status, "LIMIT_REACHED");
  assert.equal(result.allowNonCriticalWrites, false);
});

test("filesystem smaller than 3GB becomes the effective budget limit", async () => {
  const result = await sqliteMonitorForUsage(900, 1000).getUsage();
  assert.equal(result.configuredLimitBytes, DEFAULT_LIMIT_BYTES);
  assert.equal(result.limitBytes, 1000);
  assert.equal(result.status, "CRITICAL");
  assert.equal(result.usedPercent, 90);
});

test("missing SQLite filesystem measurement is UNKNOWN, not database-file-only NORMAL", async () => {
  const result = await createStorageBudgetMonitor({
    db: { get: async () => null },
    dbPath: "/data/events.db",
    dataDir: "/data",
    stat: () => ({ isFile: () => true, size: 100 }),
    readdir: () => [],
    statfs: () => { throw new Error("statfs unavailable"); },
  }).getUsage();
  assert.equal(result.databaseBytes, 300);
  assert.equal(result.usedBytes, null);
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.allowNonCriticalWrites, false);
});

test("missing PostgreSQL database measurement is UNKNOWN, not zero", async () => {
  const db = { get: async () => ({ database_bytes: null }), all: async () => [] };
  const result = await createStorageBudgetMonitor({ db, usePg: true }).getUsage();
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.usedBytes, null);
  assert.equal(result.databaseBytes, null);
  assert.equal(result.allowNonCriticalWrites, false);
});

test("PostgreSQL measurement errors are reported as UNKNOWN and fail closed", async () => {
  const db = { get: async () => { throw new Error("database unavailable"); }, all: async () => [] };
  const result = await createStorageBudgetMonitor({ db, usePg: true }).getUsage();
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.measurementError, "database unavailable");
  assert.equal(result.allowNonCriticalWrites, false);
});
