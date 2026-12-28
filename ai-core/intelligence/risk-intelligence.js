"use strict";
function assessRisk({ proposal = {}, portfolio = {}, policy = {} } = {}) {
  const reasons = [];
  const maxOpen = Number.isInteger(policy.maxOpenPositions) ? policy.maxOpenPositions : 2;
  const openKnown = Number.isInteger(portfolio.openPositions) && portfolio.openPositions >= 0;
  const open = openKnown ? portfolio.openPositions : null;
  if (proposal.action === "OPEN_POSITION" && !openKnown) reasons.push("open_position_count_unknown");
  if (openKnown && (proposal.action === "OPEN_POSITION" ? open >= maxOpen : open > maxOpen)) reasons.push("open_position_limit_exceeded");
  const riskPct = Number(proposal.riskPercent);
  const maxRisk = Number.isFinite(policy.maxProposedRiskPercent) ? policy.maxProposedRiskPercent : 1;
  if (proposal.action === "OPEN_POSITION" && (!Number.isFinite(riskPct) || riskPct <= 0 || riskPct > maxRisk)) reasons.push("proposed_risk_outside_policy");
  if (portfolio.drawdownPercent != null && (!Number.isFinite(portfolio.drawdownPercent) || portfolio.drawdownPercent < 0)) reasons.push("invalid_drawdown_data");
  return { allowedForApproval: reasons.length === 0, reasons, evaluatedAt: new Date().toISOString() };
}
module.exports = { assessRisk };
