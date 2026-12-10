"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_LIMIT_BYTES = 3 * 1024 * 1024 * 1024;
const WARNING_RATIO = 0.80;
const CRITICAL_RATIO = 0.90;

function finiteBytes(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function classifyUsage(usedBytes, limitBytes) {
  if (usedBytes == null) return "UNKNOWN";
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
    const database = await db.get("SELECT pg_database_size(current_database()) AS database_bytes");
    const tables = await db.all(
      `SELECT relname AS table_name, pg_total_relation_size(relid) AS total_bytes
         FROM pg_catalog.pg_statio_user_tables
        ORDER BY pg_total_relation_size(relid) DESC
        LIMIT 30`
    );
    const usedBytes = finiteBytes(database?.database_bytes);
    return {
      backend: "postgres",
      measurementScope: "current_database_only",
      usedBytes,
      databaseBytes: usedBytes,
      volumeUsedBytes: null,
      volumeTotalBytes: null,
      tables: (tables || []).map(row => ({
        name: String(row.table_name),
        bytes: finiteBytes(row.total_bytes),
      })),
      volumeMeasurementAvailable: false,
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
        volumeTotalBytes = finiteBytes(blockSize * Number(info.blocks));
        volumeUsedBytes = finiteBytes(blockSize * (Number(info.blocks) - Number(info.bfree)));
        filesystem = dataDir;
      } catch (_) {}
    }
    const usedBytes = volumeUsedBytes ?? databaseBytes;
    return {
      backend: "sqlite",
      measurementScope: volumeUsedBytes == null ? "database_files_only" : "filesystem_containing_data_dir",
      usedBytes,
      databaseBytes,
      volumeUsedBytes,
      volumeTotalBytes,
      tables: [],
      files,
      filesystem,
      volumeMeasurementAvailable: volumeUsedBytes != null,
    };
  }

  return {
    async getUsage() {
      const measured = usePg ? await measurePostgres() : measureSqlite();
      const status = classifyUsage(measured.usedBytes, limitBytes);
      const ratio = measured.usedBytes == null ? null : measured.usedBytes / limitBytes;
      return {
        ...measured,
        limitBytes,
        usedPercent: ratio == null ? null : Number((ratio * 100).toFixed(2)),
        remainingBytes: measured.usedBytes == null ? null : Math.max(0, limitBytes - measured.usedBytes),
        status,
        allowNonCriticalWrites: status === "NORMAL" || status === "WARNING",
        automaticDeletion: false,
        note: usePg
          ? "PostgreSQL database size is measured; Railway volume usage is not exposed by this database query."
          : "Filesystem usage is measured at DATA_DIR when statfs is available; no files are deleted.",
      };
    },
  };
}

module.exports = {
  createStorageBudgetMonitor,
  DEFAULT_LIMIT_BYTES,
  WARNING_RATIO,
  CRITICAL_RATIO,
  classifyUsage,
};
