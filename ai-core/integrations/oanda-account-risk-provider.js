"use strict";

const { createAccountRiskMetricsProvider } = require("../execution/account-risk-metrics-provider");

/**
 * Explicit composition of the OANDA snapshot provider and durable account-risk
 * metrics. Day-start equity remains an injected, independently verified source;
 * this module never substitutes the current account NAV for that baseline.
 */
function createOandaAccountRiskProvider({
  db,
  snapshotProvider,
  getVerifiedDayStartBaseline,
  clock = () => Date.now(),
  maxQuoteAgeMs = 15_000,
  maxAccountStateAgeMs = 15_000,
}) {
  if (!snapshotProvider || typeof snapshotProvider.getRiskMarketData !== "function") {
    throw new TypeError("oanda_risk_snapshot_provider_required");
  }
  const metrics = createAccountRiskMetricsProvider({
    db,
    getRiskMarketData: (args) => snapshotProvider.getRiskMarketData(args),
    getVerifiedDayStartBaseline,
    clock,
    maxQuoteAgeMs,
    maxAccountStateAgeMs,
  });
  return Object.freeze({
    migrate: () => metrics.migrate(),
    getRiskMetrics: (args) => metrics.getRiskMetrics(args),
  });
}

module.exports = { createOandaAccountRiskProvider };
