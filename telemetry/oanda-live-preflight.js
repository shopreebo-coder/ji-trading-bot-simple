"use strict";

const { resolveOandaEnvironment } = require("./oanda-environment");
const { extractOpenTrades, extractAccountRiskSnapshot } = require("./oanda-safety");

/**
 * Read-only startup preflight for the real OANDA Live account.
 * Performs GET requests only; it never creates, changes, or closes trades.
 */
function createOandaLivePreflight({ axios, accountId, apiKey, environment }) {
  if (!axios || typeof axios.get !== "function") throw new Error("live_preflight_missing_axios_get");
  if (!accountId || !apiKey) throw new Error("live_preflight_missing_credentials");

  const resolved = resolveOandaEnvironment(environment);
  if (resolved.environment !== "live") throw new Error("live_preflight_requires_live_environment");

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };

  return async function runPreflight() {
    const base = `${resolved.baseUrl}/v3/accounts/${encodeURIComponent(accountId)}`;
    const summaryResponse = await axios.get(`${base}/summary`, { headers, timeout: 10000 });
    const account = summaryResponse?.data?.account;
    if (!account || String(account.id ?? "") !== String(accountId)) {
      throw new Error("live_preflight_account_identity_mismatch");
    }
    const risk = extractAccountRiskSnapshot(summaryResponse.data);

    const tradesResponse = await axios.get(`${base}/openTrades`, { headers, timeout: 10000 });
    const trades = extractOpenTrades(tradesResponse?.data);

    return {
      ok: true,
      environment: "live",
      accountId: String(accountId),
      currency: typeof account.currency === "string" ? account.currency : null,
      balance: risk.balance,
      marginUsed: risk.marginUsed,
      openTradeCount: trades.length,
      openTradeIds: trades.map(trade => String(trade.id ?? "")).filter(Boolean),
      readOnly: true,
      ordersSubmitted: false,
    };
  };
}

module.exports = { createOandaLivePreflight };
