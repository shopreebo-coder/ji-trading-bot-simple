"use strict";

const fs = require("node:fs");
const path = require("node:path");

// The 3 GiB cap applies to the logical data module, not process RAM.
const DEFAULT_LIMIT_BYTES = 3 * 1024 * 1024 * 1024;
const WARNING_RATIO = 0.80;
const CRITICAL_RATIO = 0.90;

function finiteBytes(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function classifyUsage(usedBytes, limitBytes) {
  if (usedBytes == null || !Number.isFinite(limitBytes) || limitBytes <= 0) return "UNKNOWN";
  const ratio = usedBytes / limitBytes;
  if (ratio >= 1) return "LIMIT_REACHED";
  if (ratio >= CRITICAL_RATIO) return "CRITICAL";
  if (ratio >= WARNING_RATIO) return "WARNING";
  return "NORMAL";
}

function createStorageBudgetMonitor({
  db,
  usePg = false,
  dbPath = null,
  dataDir = null,
  limitBytes = DEFAULT_LIMIT_BYTES,
  statfs = fs.statfsSync,
  stat = fs.statSync,
  readdir = fs.readdirSync,
} = {}) {
  if (!db || typeof db.get !== "function") throw new Error("storage_monitor_missing_db_get");
  if (!Number.isSafeInteger(limitBytes) || limitBytes <= 0) throw new Error("storage_monitor_invalid_limit");

  async function measurePostgres() {
    let databaseBytes = null;
    let tables = [];
    let measurementError = null;
    try {
      const database = await db.get("SELECT pg_database_size(current_database()) AS database_bytes");
      databaseBytes = finiteBytes(database?.database_bytes);
      try {
        tables = await db.all(
          `SELECT relname AS table_name, pg_total_relation_size(relid) AS total_bytes
             FROM pg_catalog.pg_statio_user_tables
            ORDER BY pg_total_relation_size(relid) DESC
            LIMIT 30`
        ) || [];
      } catch (_) {
        // Table detail is diagnostic only; the database-size query is authoritative for this cap.
      }
    } catch (error) {
      measurementError = error?.message || "postgres_database_measurement_failed";
    }

    return {
      backend: "postgres",
      measurementScope: "current_database_only",
      dataUsedBytes: databaseBytes,
      databaseBytes,
      volumeUsedBytes: null,
      volumeTotalBytes: null,
      volumeMeasurementAvailable: false,
      dataMeasurementAvailable: databaseBytes != null,
      tables: tables.map(row => ({ name: String(row.table_name), bytes: finiteBytes(row.total_bytes) })),
      measurementError,
      note: "The 3 GiB cap measures logical size of the current PostgreSQL database. Physical Railway volume usage (including WAL and cluster files) is reported separately by Railway. No files or rows are automatically deleted.",
    };
  }

  function measureSqlite() {
    const files = [];
    if (dbPath) {
      for (const suffix of ["", "-wal", "-shm"]) {
        const filePath = dbPath + suffix;
        try {
          const info = stat(filePath);
          if (info.isFile()) files.push({ name: path.basename(filePath), bytes: info.size });
        } catch (_) {}
      }
    }
    if (dataDir) {
      let names = [];
      try { names = readdir(dataDir); } catch (_) {}
      for (const name of names) {
        if (!/^events_backup_.*\.db$/.test(name)) continue;
        try {
          const info = stat(path.join(dataDir, name));
          if (info.isFile()) files.push({ name, bytes: info.size });
        } catch (_) {}
      }
    }

    const databaseBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    let volumeUsedBytes = null;
    let volumeTotalBytes = null;
    let filesystem = null;
    if (dataDir) {
      try {
        const info = statfs(dataDir);
        const blockSize = Number(info.bsize);
        const blocks = Number(info.blocks);
        const freeBlocks = Number(info.bfree);
        if (Number.isFinite(blockSize) && blockSize > 0 &&
            Number.isFinite(blocks) && blocks > 0 &&
            Number.isFinite(freeBlocks) && freeBlocks >= 0 && freeBlocks <= blocks) {
          volumeTotalBytes = finiteBytes(blockSize * blocks);
          volumeUsedBytes = finiteBytes(blockSize * (blocks - freeBlocks));
          filesystem = dataDir;
        }
      } catch (_) {}
    }

    const volumeMeasurementAvailable = volumeUsedBytes != null && volumeTotalBytes != null;
    return {
      backend: "sqlite",
      measurementScope: volumeMeasurementAvailable ? "filesystem_containing_data_dir" : "database_files_only",
      dataUsedBytes: volumeMeasurementAvailable ? volumeUsedBytes : null,
      databaseBytes,
      volumeUsedBytes,
      volumeTotalBytes,
      volumeMeasurementAvailable,
      dataMeasurementAvailable: volumeMeasurementAvailable,
      files,
      filesystem,
      note: volumeMeasurementAvailable
        ? "The 3 GiB cap measures the filesystem containing DATA_DIR, bounded by actual filesystem capacity. No files are automatically deleted."
        : "Full filesystem usage is unavailable; the data budget is UNKNOWN and optional learning/research writes remain paused. No files are deleted.",
    };
  }

  return {
    async getUsage() {
      let measured;
      try {
        measured = usePg ? await measurePostgres() : measureSqlite();
      } catch (error) {
        measured = {
          backend: usePg ? "postgres" : "sqlite",
          measurementScope: "unavailable",
          dataUsedBytes: null,
          databaseBytes: null,
          volumeUsedBytes: null,
          volumeTotalBytes: null,
          volumeMeasurementAvailable: false,
          dataMeasurementAvailable: false,
          tables: [],
          files: [],
          measurementError: error?.message || "storage_measurement_failed",
          note: "Storage usage is unavailable. Optional learning/research writes remain paused; no files are deleted.",
        };
      }

      const effectiveLimitBytes = measured.volumeTotalBytes == null
        ? limitBytes
        : Math.min(limitBytes, measured.volumeTotalBytes);
      const status = measured.dataMeasurementAvailable
        ? classifyUsage(measured.dataUsedBytes, effectiveLimitBytes)
        : "UNKNOWN";
      const ratio = measured.dataUsedBytes == null ? null : measured.dataUsedBytes / effectiveLimitBytes;
      return {
        ...measured,
        configuredLimitBytes: limitBytes,
        limitBytes: effectiveLimitBytes,
        usedBytes: measured.dataUsedBytes,
        usedPercent: ratio == null ? null : Number((ratio * 100).toFixed(2)),
        remainingBytes: measured.dataUsedBytes == null ? null : Math.max(0, effectiveLimitBytes - measured.dataUsedBytes),
        status,
        allowNonCriticalWrites: status === "NORMAL",
        automaticDeletion: false,
      };
    },
  };
}

module.exports = { createStorageBudgetMonitor, DEFAULT_LIMIT_BYTES, WARNING_RATIO, CRITICAL_RATIO, classifyUsage };
