"use strict";
const crypto = require("node:crypto");
const EXECUTABLE = new Set(["OPEN_POSITION", "CLOSE_POSITION", "PARTIAL_CLOSE", "MOVE_STOP_LOSS", "MOVE_TAKE_PROFIT", "REDUCE_RISK"]);
class ApprovalGate {
  constructor({ store, maxAgeSeconds = 30 } = {}) { this.store = store; this.maxAgeSeconds = maxAgeSeconds; }
  async request(decision, proposedParameters = {}) {
    if (!decision || !decision.decisionId || !EXECUTABLE.has(decision.action)) throw new Error("invalid_action_request");
    if (!decision.risk?.allowedForApproval) throw new Error("risk_policy_rejected");
    const request = { requestId: crypto.randomUUID(), decisionId: decision.decisionId, action: decision.action, parameters: proposedParameters, status: "PENDING", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + this.maxAgeSeconds * 1000).toISOString() };
    await this.store.saveApproval(request);
    return request;
  }
  async resolve(requestId, approved, approver = "human") {
    const request = await this.store.getApproval(requestId);
    if (!request || request.status !== "PENDING") throw new Error("approval_not_pending");
    if (Date.now() > Date.parse(request.expiresAt)) { await this.store.updateApproval(requestId, "EXPIRED", approver); throw new Error("approval_expired"); }
    await this.store.updateApproval(requestId, approved === true ? "APPROVED" : "REJECTED", approver);
    // Approval is recorded only. There is deliberately no execution method here.
    return { requestId, status: approved === true ? "APPROVED" : "REJECTED", executionTriggered: false };
  }
}
module.exports = { ApprovalGate };
