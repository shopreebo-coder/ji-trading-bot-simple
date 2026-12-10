"use strict";

/**
 * Read-only adapter for OANDA GET /transactions/sinceid.
 * Axios is injected so tests never contact a broker.
 */
function createOandaTransactionReader({ axios, baseUrl, accountId, headers, timeout = 10000 }) {
  if (!axios || typeof axios.get !== "function") throw new Error("oanda_reader_missing_axios_get");
  if (!baseUrl) throw new Error("oanda_reader_missing_base_url");
  if (!accountId) throw new Error("oanda_reader_missing_account_id");
  if (!headers || !headers.Authorization) throw new Error("oanda_reader_missing_authorization");

  return async function fetchTransactionsSince(cursor) {
    const id = String(cursor ?? "").trim();
    if (!id || !/^\d+$/.test(id)) throw new Error("oanda_reader_invalid_transaction_cursor");

    const url = `${String(baseUrl).replace(/\/$/, "")}/v3/accounts/${encodeURIComponent(accountId)}/transactions/sinceid`;
    const response = await axios.get(url, {
      params: { id },
      headers,
      timeout,
    });

    const data = response?.data;
    if (!data || !Array.isArray(data.transactions) || data.lastTransactionID == null) {
      throw new Error("oanda_reader_invalid_response");
    }
    return {
      transactions: data.transactions,
      lastTransactionID: String(data.lastTransactionID),
    };
  };
}

module.exports = { createOandaTransactionReader };
