"use strict";

function extractOpenTrades(data) {
  const trades = data?.trades;
  if (!Array.isArray(trades)) throw new Error("invalid_open_trades_response");
  return trades;
}

function extractAccountRiskSnapshot(data) {
  const balance = Number(data?.account?.balance);
  const marginUsed = Number(data?.account?.marginUsed);
  if (!Number.isFinite(balance) || balance <= 0 ||
      !Number.isFinite(marginUsed) || marginUsed < 0) {
    throw new Error("invalid_account_risk_snapshot");
  }
  return { balance, marginUsed };
}

function extractAccountBalance(data) {
  const balance = Number(data?.account?.balance);
  if (!Number.isFinite(balance) || balance <= 0) {
    throw new Error("invalid_account_balance");
  }
  return balance;
}

function extractSpreadPips(data, symbol) {
  if (!symbol || typeof symbol !== "string") throw new Error("missing_instrument");
  const ask = Number(data?.prices?.[0]?.asks?.[0]?.price);
  const bid = Number(data?.prices?.[0]?.bids?.[0]?.price);
  if (!Number.isFinite(ask) || !Number.isFinite(bid) || bid <= 0 || ask < bid) {
    throw new Error("invalid_or_missing_pricing_quote");
  }
  const multiplier = symbol.includes("JPY") ? 0.01 : 0.0001;
  const spread = (ask - bid) / multiplier;
  if (!Number.isFinite(spread) || spread <= 0) throw new Error("invalid_or_nonpositive_spread");
  return { ask, bid, spreadPips: spread };
}

module.exports = { extractOpenTrades, extractAccountRiskSnapshot, extractAccountBalance, extractSpreadPips };
