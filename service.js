"use strict";
const { sanitizeMarketSnapshot, sanitizePosition, stableHash } = require("./validation");
const { analyzePosition } = require("../intelligence/position-intelligence");
const { buildDecision } = require("./decision-engine");
const { createDecisionCommand } = require("../execution/decision-command");
class AICoreService {
  constructor({ store, model, policy = {}, knowledgeProvider = null }) { this.store = store; this.model = model; this.policy = policy; this.knowledgeProvider = knowledgeProvider; }
  async observeMarket(raw) { const market = sanitizeMarketSnapshot(raw); return this.store.appendObservation("market", market.symbol, market, stableHash(market)); }
  async observePosition(raw, marketRaw = null) { const position = sanitizePosition(raw); const market = marketRaw ? sanitizeMarketSnapshot(marketRaw) : null; const analysis = analyzePosition(position, market); await this.store.appendObservation("position", position.tradeId, { position, analysis }, stableHash({ position, analysis })); return analysis; }
  async decide({ market: rawMarket, position: rawPosition = null, portfolio = {} }) {
    const market = sanitizeMarketSnapshot(rawMarket); const position = rawPosition ? sanitizePosition(rawPosition) : null;
    const positionAnalysis = position ? analyzePosition(position, market) : null;
    const [recentObservations, recentTradeExperiences, knowledge] = await Promise.all([
      typeof this.store.getRecentObservations === "function" ? this.store.getRecentObservations({ limit: 12 }) : [],
      typeof this.store.getRecentTradeExperiences === "function" ? this.store.getRecentTradeExperiences({ symbol: market.symbol, limit: 20 }) : [],
      this.knowledgeProvider ? this.knowledgeProvider({ symbol: market.symbol }) : Promise.resolve({ available: false, artifacts: [] }),
    ]);
    const context = {
      market, position, positionAnalysis, portfolio, policy: this.policy,
      memory: { recentObservations, recentTradeExperiences },
      knowledge,
    };
    const analysis = await this.model.analyze(context);
    const decision = buildDecision({ analysis, market, position, portfolio, policy: this.policy, knowledge });
    await this.store.saveDecision(decision);
    await this.store.appendObservation("decision_context", decision.decisionId, { context, decision }, stableHash({ context, decision }));
    return decision;
  }

  async decideCommand({ market, position = null, portfolio = {}, accountStateVersion, correlationId, nowMs, ttlMs }) {
    const decision = await this.decide({ market, position, portfolio });
    const result = createDecisionCommand(decision, { accountStateVersion, correlationId, nowMs, ttlMs });
    return { decision, ...result };
  }
}
module.exports = { AICoreService };
