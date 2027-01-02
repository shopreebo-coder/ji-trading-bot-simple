"use strict";

const { Pool } = require("pg");
const { ensureSchema } = require("../telemetry/migrations/autoMigrate");

async function main() {
  const url = String(process.env.DATABASE_URL || "");
  if (!(url.startsWith("postgres://") || url.startsWith("postgresql://"))) {
    throw new Error("DATABASE_URL_postgresql_required");
  }
  const pool = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 10000 });
  try {
    const result = await ensureSchema(pool);
    if (!result.ok) throw new Error("postgres_schema_migration_not_ok");
    console.log(JSON.stringify({ ok: true, backend: result.backend, applied: result.applied, skipped: result.skipped }));
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  console.error("[POSTGRES MIGRATION] FAILED:", error.message);
  process.exitCode = 1;
});
