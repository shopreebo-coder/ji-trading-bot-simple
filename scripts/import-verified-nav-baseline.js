"use strict";

const { Pool } = require("pg");
const { normalizeVerifiedDayStartBaseline } = require("../ai-core/integrations/verified-day-start-baseline");

async function main() {
  const url = String(process.env.DATABASE_URL || "");
  if (!/^postgres(?:ql)?:\/\//i.test(url)) throw new Error("DATABASE_URL_postgresql_required");
  const baseline = normalizeVerifiedDayStartBaseline({
    accountId: process.env.AI_CORE_BASELINE_ACCOUNT_ID,
    environment: process.env.AI_CORE_BASELINE_ENVIRONMENT,
    utcDay: process.env.AI_CORE_BASELINE_UTC_DAY,
    observedAt: process.env.AI_CORE_BASELINE_OBSERVED_AT,
    equity: process.env.AI_CORE_BASELINE_EQUITY,
    source: process.env.AI_CORE_BASELINE_SOURCE,
    evidenceRef: process.env.AI_CORE_BASELINE_EVIDENCE_REF,
  });
  if (baseline.accountId !== String(process.env.OANDA_ACCOUNT_ID || "").trim()) throw new Error("verified_nav_baseline_account_must_match_oanda_account");
  if (baseline.environment !== String(process.env.OANDA_ENV || "").trim().toLowerCase()) throw new Error("verified_nav_baseline_environment_must_match_oanda_env");

  const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 10000 });
  try {
    await pool.query(
      `INSERT INTO ai_core_verified_day_start_baselines
         (account_id, utc_day, equity, observed_at, environment, source, evidence_ref)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (account_id, utc_day, environment) DO NOTHING`,
      [baseline.accountId, baseline.utcDay, baseline.equity, baseline.observedAt, baseline.environment, baseline.source, baseline.evidenceRef]
    );
    const { rows } = await pool.query(
      `SELECT account_id, utc_day, equity, observed_at, environment, source, evidence_ref
         FROM ai_core_verified_day_start_baselines
        WHERE account_id=$1 AND utc_day=$2 AND environment=$3`,
      [baseline.accountId, baseline.utcDay, baseline.environment]
    );
    const saved = rows[0];
    if (!saved || Number(saved.equity) !== baseline.equity || saved.observed_at !== baseline.observedAt || saved.source !== baseline.source || saved.evidence_ref !== baseline.evidenceRef) {
      throw new Error("verified_nav_baseline_conflict_existing_row_not_overwritten");
    }
    console.log(JSON.stringify({ ok: true, accountId: baseline.accountId, environment: baseline.environment, utcDay: baseline.utcDay, observedAt: baseline.observedAt, source: baseline.source, evidenceRef: baseline.evidenceRef }));
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  console.error("[VERIFIED NAV BASELINE] FAILED:", error.message);
  process.exitCode = 1;
});
