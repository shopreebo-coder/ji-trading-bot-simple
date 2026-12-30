"use strict";

// The ONLY OANDA network boundary in FOREX ENGINE PRO. Constructed by Live;
// AI Core receives this narrow port and never receives credentials or HTTP.
const { createOandaReadClient } = require("./oanda-read-adapter");
const { OandaExecutionAdapter } = require("./oanda-execution-adapter");

function createOandaBrokerGateway({ http, baseUrl, accountId, apiKey }) {
  if (!http || typeof http.get !== "function" || typeof http.post !== "function" || typeof http.put !== "function") throw new TypeError("live_oanda_http_client_required");
  if (typeof apiKey !== "string" || !apiKey.trim() || typeof accountId !== "string" || !accountId.trim()) throw new Error("live_oanda_credentials_required");
  if (baseUrl !== "https://api-fxpractice.oanda.com" && baseUrl !== "https://api-fxtrade.oanda.com") throw new Error("live_oanda_endpoint_not_allowlisted");
  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const read = createOandaReadClient({ http, baseUrl, accountId, headers });
  const execution = new OandaExecutionAdapter({ http, baseUrl, accountId, headers });
  return Object.freeze({
    environment: baseUrl === "https://api-fxpractice.oanda.com" ? "practice" : "live",
    getPrice: (...args) => read.getPrice(...args),
    getCandles: (...args) => read.getCandles(...args),
    getAccount: (...args) => read.getAccount(...args),
    getOpenTrades: (...args) => read.getOpenTrades(...args),
    getClosedTrades: (...args) => read.getClosedTrades(...args),
    getInstrumentSpecifications: (...args) => read.getInstrumentSpecifications(...args),
    getTransactionCursor: (...args) => read.getTransactionCursor(...args),
    getTransaction: (...args) => read.getTransaction(...args),
    getTransactionsSinceId: (...args) => read.getTransactionsSinceId(...args),
    execute: (command) => execution.execute(command),
  });
}

module.exports = { createOandaBrokerGateway };
