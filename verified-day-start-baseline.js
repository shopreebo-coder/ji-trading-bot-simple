"use strict";

const ALLOWED_SOURCES = new Set(["oanda_account_statement", "oanda_midnight_snapshot"]);

function normalizeVerifiedDayStartBaseline(input = {}) {
  const accountId = typeof input.accountId === "string" ? input.accountId.trim() : "";
  const environment = String(input.environment || "").trim().toLowerCase();
  const utcDay = String(input.utcDay || "").trim();
  const observedAt = String(input.observedAt || "").trim();
  const equity = Number(input.equity);
  const source = String(input.source || "").trim();
  const evidenceRef = String(input.evidenceRef || "").trim();

  if (!accountId || accountId.length > 128) throw new Error("verified_nav_baseline_account_id_invalid");
  if (!["practice", "live"].includes(environment)) throw new Error("verified_nav_baseline_environment_invalid");
  const dayDate = /^\d{4}-\d{2}-\d{2}$/.test(utcDay) ? new Date(`${utcDay}T00:00:00.000Z`) : null;
  if (!dayDate || !Number.isFinite(dayDate.getTime()) || dayDate.toISOString().slice(0, 10) !== utcDay) {
    throw new Error("verified_nav_baseline_utc_day_invalid");
  }
  if (observedAt !== `${utcDay}T00:00:00.000Z`) throw new Error("verified_nav_baseline_must_be_exact_utc_midnight");
  if (!Number.isFinite(equity) || equity <= 0) throw new Error("verified_nav_baseline_equity_invalid");
  if (!ALLOWED_SOURCES.has(source)) throw new Error("verified_nav_baseline_source_invalid");
  if (evidenceRef.length < 3 || evidenceRef.length > 300) throw new Error("verified_nav_baseline_evidence_reference_required");

  return Object.freeze({ accountId, environment, utcDay, observedAt, equity, source, evidenceRef });
}

module.exports = { normalizeVerifiedDayStartBaseline, ALLOWED_SOURCES };
