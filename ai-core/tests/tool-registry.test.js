"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createToolRegistry } = require("../agent/tool-registry");

test("market tool reports missing data without inventing values", async () => {
  const tools = createToolRegistry();
  const result = await tools.invoke("analyze_market", { snapshot: { symbol: "EUR_USD", bid: 1.1, ask: 1.1002 } });
  assert.deepEqual(result.missingFields, ["atr", "momentum"]);
  assert.equal(result.executionAllowed, false);
});
test("live telemetry tool marks dashboard data as read-only and incomplete", async () => {
  const tools = createToolRegistry();
  const result = await tools.invoke("summarize_live_telemetry", { live: { openTrades: { EUR_USD: { side: "BUY", pips: 4, peak: 7 } } } });
  assert.equal(result.readOnly, true);
  assert.equal(result.executionEnabled, false);
  assert.equal(result.positions[0].dataQuality.brokerTradeId, false);
});
test("tool registry rejects non-allowlisted operation names", async () => {
  const tools = createToolRegistry();
  await assert.rejects(tools.invoke("execute_trade", {}), /tool_not_allowlisted/);
});


test("trade performance tool reports descriptive statistics from persisted close outcomes", async () => {
  const store = { async getTradeExperiencesForAnalysis({ symbol, limit }) {
    assert.equal(symbol, "EUR_USD"); assert.equal(limit, 100);
    return [
      { eventType: "trade_close", symbol: "EUR_USD", payload: { realizedProfitPips: 4, mfe: 8, synthetic: false, exitEfficiency: 50 } },
      { eventType: "trade_close", symbol: "EUR_USD", payload: { realizedProfitPips: -2, mfe: 3, synthetic: false, exitEfficiency: null } }
    ];
  } };
  const tools = createToolRegistry({ store });
  const result = await tools.invoke("analyze_trade_performance", { symbol: "EUR_USD", limit: 100 });
  assert.equal(result.realized.netPips, 2);
  assert.equal(result.realized.expectancyPipsPerTrade, 1);
  assert.equal(result.exitObservations.tradesWithExitEfficiency, 1);
  assert.equal(result.executionAllowed, undefined);
  assert.equal(result.readOnly, true);
});
