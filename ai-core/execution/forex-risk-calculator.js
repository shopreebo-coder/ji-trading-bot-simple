"use strict";

function finite(value) { return typeof value === "number" && Number.isFinite(value); }
const FX_CURRENCIES = new Set(["USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD"]);

/**
 * Resolves the conservative conversion rate from a quote currency into the
 * account currency. Rates must be explicit, fresh OANDA bid/ask observations.
 * No synthetic cross rates or stale-rate fallbacks are constructed.
 */
function resolveQuoteToAccountRate({ quoteCurrency, accountCurrency, conversionRates, nowMs = Date.now(), maxAgeMs = 15_000 }) {
  if (typeof quoteCurrency !== "string" || !/^[A-Z]{3}$/.test(quoteCurrency) ||
      typeof accountCurrency !== "string" || !/^[A-Z]{3}$/.test(accountCurrency)) {
    throw new Error("risk_currency_code_invalid");
  }
  if (quoteCurrency === accountCurrency) return 1;
  if (!conversionRates || typeof conversionRates !== "object") throw new Error("risk_conversion_rates_unavailable");

  const direct = conversionRates[`${quoteCurrency}_${accountCurrency}`];
  if (direct) {
    validateRate(direct, nowMs, maxAgeMs);
    return direct.bid;
  }
  const inverse = conversionRates[`${accountCurrency}_${quoteCurrency}`];
  if (inverse) {
    validateRate(inverse, nowMs, maxAgeMs);
    return 1 / inverse.ask;
  }
  throw new Error("risk_conversion_pair_unavailable");
}

function validateRate(rate, nowMs, maxAgeMs) {
  if (!rate || !finite(rate.bid) || !finite(rate.ask) || rate.bid <= 0 || rate.ask < rate.bid) {
    throw new Error("risk_conversion_rate_invalid");
  }
  const observedAt = Date.parse(rate.observedAt || "");
  if (!Number.isFinite(observedAt) || !Number.isInteger(maxAgeMs) || maxAgeMs < 0 ||
      nowMs - observedAt > maxAgeMs || observedAt - nowMs > 5_000) {
    throw new Error("risk_conversion_rate_stale");
  }
}

/**
 * Calculates stop-distance risk for a standard FX pair in account-currency
 * percentage. OANDA FX units represent base-currency units. Non-FX instruments
 * and missing conversion observations fail closed.
 */
function calculateForexRiskPercent({ symbol, side, units, entryPrice, stopLoss, equity, accountCurrency, conversionRates, nowMs = Date.now(), maxConversionAgeMs = 15_000 }) {
  if (typeof symbol !== "string" || !/^[A-Z]{3}_[A-Z]{3}$/.test(symbol) ||
      !FX_CURRENCIES.has(symbol.split("_")[0]) || !FX_CURRENCIES.has(symbol.split("_")[1])) {
    throw new Error("risk_fx_symbol_required");
  }
  if (!new Set(["BUY", "SELL"]).has(side)) throw new Error("risk_side_invalid");
  for (const [field, value] of Object.entries({ units, entryPrice, stopLoss, equity })) {
    if (!finite(value) || value <= 0) throw new Error(`risk_${field}_invalid`);
  }
  if ((side === "BUY" && stopLoss >= entryPrice) || (side === "SELL" && stopLoss <= entryPrice)) {
    throw new Error("risk_stop_loss_wrong_side");
  }
  const [, quoteCurrency] = symbol.split("_");
  const conversionRate = resolveQuoteToAccountRate({
    quoteCurrency, accountCurrency, conversionRates,
    nowMs, maxAgeMs: maxConversionAgeMs,
  });
  const lossInQuoteCurrency = units * Math.abs(entryPrice - stopLoss);
  const lossInAccountCurrency = lossInQuoteCurrency * conversionRate;
  const riskPercent = (lossInAccountCurrency / equity) * 100;
  if (!finite(riskPercent) || riskPercent <= 0) throw new Error("risk_calculation_invalid");
  return Object.freeze({
    riskPercent,
    lossInQuoteCurrency,
    lossInAccountCurrency,
    quoteCurrency,
    accountCurrency,
    conversionRate,
  });
}

module.exports = { resolveQuoteToAccountRate, calculateForexRiskPercent };
