"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { AgentRuntime } = require("../agent/runtime");
const { createToolRegistry } = require("../agent/tool-registry");

test("agent uses allowlisted read-only tool then returns final answer", async () => {
  const calls = []; const saved = [];
  const model = { async respondWithTools(messages) {
    calls.push(messages.length);
    if (calls.length === 1) return { message: { role: "assistant", content: null, tool_calls: [{ id: "call1", type: "function", function: { name: "analyze_market", arguments: JSON.stringify({ snapshot: { symbol: "EUR_USD", bid: 1.1, ask: 1.1001, atrPips: 8, momentum: -0.2 } }) } }] } };
    return { message: { role: "assistant", content: "Spread and momentum were assessed; no action was executed." } };
  } };
  const store = { async saveAgentRun(r) { saved.push(r); } };
  const agent = new AgentRuntime({ model, tools: createToolRegistry(), store });
  const result = await agent.run({ task: "Review this market", context: {} });
  assert.match(result.finalText, /no action/);
  assert.equal(result.toolTrace.length, 1);
  assert.equal(result.executionTriggered, false);
  assert.equal(saved.length, 1);
});

test("agent rejects unknown tools", async () => {
  const model = { async respondWithTools() { return { message: { role: "assistant", tool_calls: [{ id: "x", function: { name: "place_order", arguments: "{}" } }] } }; } };
  const agent = new AgentRuntime({ model, tools: createToolRegistry(), store: { async saveAgentRun() {} } });
  await assert.rejects(agent.run({ task: "Do something" }), /tool_not_allowlisted/);
});

test("agent stops when model exceeds tool-round limit", async () => {
  const model = { async respondWithTools() { return { message: { role: "assistant", tool_calls: [{ id: "x", function: { name: "analyze_market", arguments: JSON.stringify({ snapshot: { symbol: "EUR_USD" } }) } }] } }; } };
  const agent = new AgentRuntime({ model, tools: createToolRegistry(), store: { async saveAgentRun() {} }, maxToolRounds: 1 });
  await assert.rejects(agent.run({ task: "Review" }), /agent_tool_round_limit_reached/);
});
