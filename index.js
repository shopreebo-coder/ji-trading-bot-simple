"use strict";
const { MemoryStore } = require("./memory/store");
const { ModelGateway } = require("./core/model-gateway");
const { AICoreService } = require("./core/service");
const { ApprovalGate } = require("./authorization/approval-gate");
const { createAICoreRouter } = require("./api/router");
const { AgentRuntime } = require("./agent/runtime");
const { createToolRegistry } = require("./agent/tool-registry");
const { createLiveExperienceIngestor } = require("./integrations/live-experience-ingestor");
const { DurableCommandLedger } = require("./execution/durable-command-ledger");
async function createAICore({ db, policy = {}, engineReader = null, projectReader = null, knowledgeProvider = null, canWriteNonCritical = async () => true }) {
  const store = new MemoryStore(db, { canWriteNonCritical }); await store.migrate();
  const commandLedger = new DurableCommandLedger({ db });
  await commandLedger.migrate();
  const model = new ModelGateway();
  const service = new AICoreService({ store, model, policy, knowledgeProvider });
  const experienceIngestor = engineReader ? createLiveExperienceIngestor({ engineReader, store }) : null;
  const tools = createToolRegistry({ store, engineReader, experienceIngestor, projectReader });
  const agent = new AgentRuntime({ model, tools, store, maxToolRounds: Number(process.env.AI_CORE_MAX_TOOL_ROUNDS || 5) });
  const approvalGate = new ApprovalGate({ store, maxAgeSeconds: Number(process.env.AI_CORE_APPROVAL_TTL_SECONDS || 30) });
  return { store, model, service, agent, tools, approvalGate, commandLedger, experienceIngestor, createRouter: (options = {}) => createAICoreRouter({ service, store, agent, approvalGate, ...options }) };
}
module.exports = { createAICore };
