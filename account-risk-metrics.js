"use strict";

const { resolveQuoteToAccountRate } = require("./forex-risk-calculator");

function finite(value) { return typeof value === "number" && Number.isFinite(value); }

// The SQLite adapter uses one synchronous connection per db object. Serialize
// transaction callbacks for that connection so concurrent async callers cannot
// interleave BEGIN/COMMIT boundaries. PostgreSQL is serialized conservatively
// too; its SQL upserts remain safe across separate processes/connections.
const transactionQueues = new WeakMap();
async function runSerializedTransaction(db, callback) {
  const previous = transactionQueues.get(db) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  transactionQueues.set(db, previous.then(() => current));
  await previous;
  try {
    return await db.transaction(callback);
  } finally {
    release();
  }
}

/**
 * Calculates gross FX notional exposure as a percentage of current equity.
 * Every open position must have a fresh two-sided quote and a fresh quote-to-
 * account-currency conversion observation. No netting or inferred cross rates.
 */
function calculateGrossExposurePercent({ positions, markets, accountCurrency, equity, conversionRates, nowMs = Date.now(), maxQuoteAgeMs = 15_000 }) {
  if (!Array.isArray(positions) || !markets || typeof markets !== "object") throw new Error("risk_exposure_inputs_unavailable");
  if (typeof accountCurrency !== "string" || !/^[A-Z]{3}$/.test(accountCurrency)) throw new Error("risk_account_currency_invalid");
  if (!finite(equity) || equity <= 0) throw new Error("risk_equity_invalid");
  let grossNotional = 0;
  for (const position of positions) {
    if (!position || typeof position.symbol !== "string" || !/^[A-Z]{3}_[A-Z]{3}$/.test(position.symbol)) throw new Error("risk_exposure_symbol_invalid");
    if (!finite(position.units) || position.units <= 0 || !["BUY", "SELL"].includes(position.side)) throw new Error("risk_exposure_position_invalid");
    const quote = markets[position.symbol];
    if (!quote || !finite(quote.bid) || !finite(quote.ask) || quote.bid <= 0 || quote.ask < quote.bid) throw new Error("risk_exposure_quote_invalid");
    const observedAt = Date.parse(quote.observedAt || "");
    if (!Number.isFinite(observedAt) || nowMs - observedAt > maxQuoteAgeMs || observedAt - nowMs > 5_000) throw new Error("risk_exposure_quote_stale");
    const markPrice = position.side === "BUY" ? quote.bid : quote.ask;
    const quoteCurrency = position.symbol.split("_")[1];
    const conversion = resolveQuoteToAccountRate({ quoteCurrency, accountCurrency, conversionRates, nowMs, maxAgeMs: maxQuoteAgeMs });
    grossNotional += position.units * markPrice * conversion;
  }
  const grossExposurePercent = grossNotional / equity * 100;
  if (!finite(grossExposurePercent) || grossExposurePercent < 0) throw new Error("risk_exposure_calculation_invalid");
  return Object.freeze({ grossExposurePercent, grossNotionalAccountCurrency: grossNotional, accountCurrency });
}

/**
 * Durable equity high-water and UTC-day baseline storage. Baselines are never
 * silently initialized from an arbitrary mid-day observation: callers must
 * provide an explicitly verified day-start equity when opening a new UTC day.
 */
class DurableEquityBaselineStore {
  constructor({ db }) {
    if (!db || typeof db.exec !== "function" || typeof db.run !== "function" || typeof db.get !== "function" || typeof db.transaction !== "function") throw new TypeError("risk_baseline_transactional_database_required");
    this.db = db;
    this.ready = false;
  }

  async migrate() {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_core_equity_risk_baselines (
        account_id TEXT NOT NULL,
        utc_day TEXT NOT NULL,
        day_start_equity REAL NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, utc_day)
      );
      CREATE TABLE IF NOT EXISTS ai_core_equity_high_water (
        account_id TEXT PRIMARY KEY,
        high_water_equity REAL NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    this.ready = true;
    return true;
  }

  async establishDayBaseline({ accountId, utcDay, dayStartEquity, observedAt }) {
    this.#assertReady();
    if (typeof accountId !== "string" || !accountId.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(utcDay || "") || !finite(dayStartEquity) || dayStartEquity <= 0 || !Number.isFinite(Date.parse(observedAt || ""))) throw new Error("risk_day_baseline_invalid");
    const timestamp = new Date(Date.parse(observedAt)).toISOString();
    return runSerializedTransaction(this.db, async tx => {
      const result = await tx.run(
        "INSERT INTO ai_core_equity_risk_baselines (account_id, utc_day, day_start_equity, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_id, utc_day) DO NOTHING",
        accountId, utcDay, dayStartEquity, timestamp,
      );
      const existing = await tx.get("SELECT day_start_equity FROM ai_core_equity_risk_baselines WHERE account_id = ? AND utc_day = ?", accountId, utcDay);
      if (!existing) throw new Error("risk_day_baseline_write_unresolved");
      // Initialize the account high-water atomically with the first verified
      // day baseline. Never lower a previously observed high-water value.
      await tx.run(
        "INSERT INTO ai_core_equity_high_water (account_id, high_water_equity, updated_at) VALUES (?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET high_water_equity = CASE WHEN ai_core_equity_high_water.high_water_equity > excluded.high_water_equity THEN ai_core_equity_high_water.high_water_equity ELSE excluded.high_water_equity END, updated_at = excluded.updated_at",
        accountId, Number(existing.day_start_equity), timestamp,
      );
      return { created: Number(result?.changes || 0) > 0, dayStartEquity: Number(existing.day_start_equity) };
    });
  }

  async observeEquity({ accountId, utcDay, equity, observedAt }) {
    this.#assertReady();
    if (typeof accountId !== "string" || !accountId.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(utcDay || "") || !finite(equity) || equity <= 0 || !Number.isFinite(Date.parse(observedAt || ""))) throw new Error("risk_equity_observation_invalid");
    const timestamp = new Date(Date.parse(observedAt)).toISOString();
    return runSerializedTransaction(this.db, async tx => {
      const baseline = await tx.get("SELECT day_start_equity FROM ai_core_equity_risk_baselines WHERE account_id = ? AND utc_day = ?", accountId, utcDay);
      if (!baseline) throw new Error("risk_day_baseline_missing");
      // The upsert is monotonic and atomic across concurrent workers. Read the
      // resulting high-water in the same transaction as the update.
      await tx.run(
        "INSERT INTO ai_core_equity_high_water (account_id, high_water_equity, updated_at) VALUES (?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET high_water_equity = CASE WHEN ai_core_equity_high_water.high_water_equity > excluded.high_water_equity THEN ai_core_equity_high_water.high_water_equity ELSE excluded.high_water_equity END, updated_at = excluded.updated_at",
        accountId, equity, timestamp,
      );
      const row = await tx.get("SELECT high_water_equity FROM ai_core_equity_high_water WHERE account_id = ?", accountId);
      if (!row || !finite(Number(baseline.day_start_equity)) || !finite(Number(row.high_water_equity))) throw new Error("risk_baseline_read_invalid");
      const dayStartEquity = Number(baseline.day_start_equity);
      const highWaterEquity = Number(row.high_water_equity);
      return Object.freeze({
        dailyLossPercent: Math.max(0, (dayStartEquity - equity) / dayStartEquity * 100),
        drawdownPercent: Math.max(0, (highWaterEquity - equity) / highWaterEquity * 100),
        dayStartEquity,
        highWaterEquity,
      });
    });
  }

  #assertReady() { if (!this.ready) throw new Error("risk_baseline_store_not_migrated"); }
}

module.exports = { calculateGrossExposurePercent, DurableEquityBaselineStore };
