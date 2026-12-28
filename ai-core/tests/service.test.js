"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { AICoreService } = require("../core/service");
const { validateCommand } = require("../execution/command-contract");

function market() {
  return { source:"unit-test", symbol:"EUR_USD", timeframe:"M5", bid:1.1, ask:1.1002, spread:0.0002 };
}

test("AI Core records validated market observations before analysis", async () => {
  const observations=[];
  const store={
    async appendObservation(...args){observations.push(args);return {kind:args[0],entityId:args[1]};},
    async getRecentObservations(){return [];},
    async getRecentTradeExperiences(){return [];},
    async saveDecision(){}
  };
  const model={async analyze(){return {action:"NO_TRADE",rationale:"No validated setup",confidence:0.9};}};
  const core=new AICoreService({store,model,policy:{executionAuthority:"AI_CORE",executionEnabled:false}});
  const result=await core.observeMarket(market());
  assert.equal(result.kind,"market");
  assert.equal(observations.length,1);
  assert.equal(observations[0][1],"EUR_USD");
});

test("position observation does not treat a market object as a clock", async () => {
  const observations=[];
  const store={async appendObservation(...args){observations.push(args);}};
  const core=new AICoreService({store,model:{},policy:{}});
  const result=await core.observePosition({
    tradeId:"trade-1",symbol:"EUR_USD",side:"BUY",units:100,
    unrealizedPnl:0.5,minutesOpen:2,mfe:1.2,mae:-0.3
  });
  assert.equal(result.mode,"OBSERVATION_ONLY");
  assert.equal(result.facts.ageMinutes,2);
  assert.equal(observations.length,1);
});

test("AI Core decision cannot become an execution command when execution is disabled", async () => {
  const store={
    async appendObservation(){},
    async getRecentObservations(){return [];},
    async getRecentTradeExperiences(){return [];},
    async saveDecision(){}
  };
  const model={async analyze(){return {action:"NO_TRADE",rationale:"Wait",confidence:0.95};}};
  const core=new AICoreService({store,model,policy:{executionAuthority:"AI_CORE",executionEnabled:false}});
  const result=await core.decideCommand({market:market(),accountStateVersion:"test-state-v1"});
  assert.equal(result.decision.executable,false);
  assert.equal(result.blocked,true);
  assert.equal(result.command,null);
});

test("command contract rejects expired and malformed execution commands", () => {
  const now=Date.now();
  const base={
    apiVersion:"1.0",messageId:"m1",decisionId:"d1",correlationId:"c1",
    createdAt:new Date(now).toISOString(),expiresAt:new Date(now+10000).toISOString(),
    sourceSnapshotHash:"hash",accountStateVersion:"state-v1",action:"OPEN",
    reasonCode:"test",symbol:"EUR_USD",tradeId:null,side:"BUY",
    units:100,riskPercent:0.5,stopLoss:1.09,takeProfit:1.12,closeUnits:null
  };
  assert.equal(validateCommand(base,now).action,"OPEN");
  assert.throws(()=>validateCommand({...base,expiresAt:new Date(now-1).toISOString()},now),/command_expired/);
  assert.throws(()=>validateCommand({...base,units:0},now),/open_command_protection_size_and_risk_required/);
});
