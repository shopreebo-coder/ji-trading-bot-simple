'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeEvent, buildTradeLifecycles } = require('../intelligence/trade-lifecycle');
const { createLifecycleSnapshot } = require('../integrations/engine-event-adapter');

test('normalizes JSON-string event payloads and millisecond timestamps', () => {
  const e = normalizeEvent({ type:'trade_open', ts:1700000000000, data:JSON.stringify({signalId:'s1',symbol:'EUR_USD'}) });
  assert.equal(e.signalId, 's1'); assert.equal(e.ts, 1700000000000);
});
test('builds lifecycle from exact signalId and keeps entry and outcome facts', () => {
  const s = buildTradeLifecycles([
    {type:'trade_open',ts:1700000000000,data:{signalId:'s1',symbol:'EUR_USD',side:'buy',units:1000,stopLossPips:12}},
    {type:'break_even',ts:1700000001000,data:{signalId:'s1',symbol:'EUR_USD',liveAction:'MOVE_BE'}},
    {type:'trade_close',ts:1700000004000,data:{signalId:'s1',symbol:'EUR_USD',profitPips:3,mfe:8,mae:-2,outcome:'WIN'}}
  ]);
  const t=s.lifecycles[0]; assert.equal(t.status,'CLOSED'); assert.equal(t.durationMs,4000);
  assert.equal(t.entry.units,1000); assert.equal(t.outcome.mfe,8); assert.equal(t.milestones[0].type,'break_even');
});
test('does not merge events with no stable signal or trade identifier', () => {
  const s=buildTradeLifecycles([{type:'trade_open',ts:1,data:{symbol:'EUR_USD'}},{type:'trade_close',ts:2,data:{symbol:'EUR_USD'}}]);
  assert.equal(s.lifecycles.length,0); assert.equal(s.unlinkedEvents.length,2);
});
test('flags duplicate opens and closes instead of selecting one', () => {
  const s=buildTradeLifecycles([
    {type:'trade_open',ts:1,data:{signalId:'x',symbol:'EUR_USD'}},
    {type:'trade_open',ts:2,data:{signalId:'x',symbol:'EUR_USD'}},
    {type:'trade_close',ts:3,data:{signalId:'x',symbol:'EUR_USD'}},
    {type:'trade_close',ts:4,data:{signalId:'x',symbol:'EUR_USD'}}
  ]);
  assert.equal(s.lifecycles[0].status,'INCOMPLETE');
  assert.ok(s.lifecycles[0].quality.includes('multiple_open_events'));
  assert.ok(s.lifecycles[0].quality.includes('multiple_close_events'));
});
test('unknown event types are reported but retained as milestones', () => {
  const s=buildTradeLifecycles([{type:'trade_open',ts:1,data:{signalId:'x'}},{type:'new_future_event',ts:2,data:{signalId:'x'}}]);
  assert.ok(s.summary.unknownEventTypes.includes('new_future_event'));
  assert.equal(s.lifecycles[0].milestones[0].type,'new_future_event');
});
test('does not infer absent financial values', () => {
  const s=buildTradeLifecycles([{type:'trade_open',ts:1,data:{signalId:'x'}},{type:'trade_close',ts:2,data:{signalId:'x'}}]);
  assert.equal(s.lifecycles[0].entry.units,null); assert.equal(s.lifecycles[0].outcome.mae,null);
});
test('snapshot adapter is read-only and validates input', () => {
  const s=createLifecycleSnapshot({eventRows:[]}); assert.equal(s.safety.executionAllowed,false);
  assert.throws(()=>createLifecycleSnapshot({eventRows:{}}),/eventRows_must_be_array/);
});
