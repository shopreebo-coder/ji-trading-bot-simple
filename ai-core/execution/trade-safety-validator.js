"use strict";

function finite(value) { return typeof value === "number" && Number.isFinite(value); }
function veto(reason) { return { allowed: false, reason }; }
function allow() { return { allowed: true, reason: null }; }

/**
 * Veto-only account/market/position validation. All limits are explicit policy
 * inputs; missing account facts fail closed for commands that increase exposure.
 * This module never edits or repairs an AI CORE command.
 */
function validateTradeSafety(command, state, policy = {}) {
  if (!command || !state || state.available !== true) return veto("account_state_unavailable");
  const market = state.markets?.[command.symbol] || state.market;
  const position = command.tradeId ? (state.positions || []).find(p => String(p.tradeId) === String(command.tradeId)) : null;
  const isExposureIncrease = command.action === "OPEN";

  if (isExposureIncrease) {
    const requiredAccount = ["equity", "marginAvailable", "dailyLossPercent", "drawdownPercent", "grossExposurePercent", "openPositions"];
    for (const key of requiredAccount) if (!finite(state.account?.[key])) return veto(`account_${key}_unknown`);
    const limits = [
      ["daily_loss_limit", state.account.dailyLossPercent, policy.maxDailyLossPercent, "max"],
      ["drawdown_limit", state.account.drawdownPercent, policy.maxDrawdownPercent, "max"],
      ["gross_exposure_limit", state.account.grossExposurePercent, policy.maxGrossExposurePercent, "max"],
      ["open_position_limit", state.account.openPositions, policy.maxOpenPositions, "max"],
    ];
    for (const [reason, actual, limit, kind] of limits) {
      if (!finite(limit) || limit < 0) return veto(`policy_${reason}_missing`);
      if (reason === "open_position_limit" ? actual >= limit : actual > limit) return veto(reason);
    }
    if (policy.maxDailyTrades != null) {
      if (!finite(state.account.dailyTrades) || !Number.isInteger(policy.maxDailyTrades) || policy.maxDailyTrades < 1) return veto("daily_trade_count_or_limit_unknown");
      if (state.account.dailyTrades >= policy.maxDailyTrades) return veto("daily_trade_limit_reached");
    }
    if (!finite(policy.minMarginAvailable) || state.account.marginAvailable < policy.minMarginAvailable) return veto("insufficient_available_margin");
    if (!finite(command.riskPercent) || command.riskPercent <= 0 || !finite(policy.maxRiskPercent) || command.riskPercent > policy.maxRiskPercent) return veto("proposed_risk_outside_policy");
    if (!market || !finite(market.bid) || !finite(market.ask) || market.bid <= 0 || market.ask < market.bid) return veto("market_quote_unavailable");
    if (!validPrice(command.stopLoss, policy.pricePrecision?.[command.symbol]) || !validPrice(command.takeProfit, policy.pricePrecision?.[command.symbol])) return veto("invalid_price_precision");
    const reference = command.side === "BUY" ? market.ask : market.bid;
    const minDistance = policy.minStopDistance?.[command.symbol];
    if (!finite(minDistance) || minDistance < 0) return veto("minimum_stop_distance_policy_missing");
    if (command.side === "BUY" && !(command.stopLoss < reference - minDistance && command.takeProfit > reference + minDistance)) return veto("invalid_buy_protection_direction_or_distance");
    if (command.side === "SELL" && !(command.stopLoss > reference + minDistance && command.takeProfit < reference - minDistance)) return veto("invalid_sell_protection_direction_or_distance");
  }

  if (["MODIFY_SL", "MODIFY_TP", "PARTIAL_CLOSE", "CLOSE"].includes(command.action)) {
    if (!position) return veto("position_not_found");
    if (position.symbol !== command.symbol) return veto("position_symbol_mismatch");
    if (!finite(position.units) || position.units <= 0) return veto("position_units_unknown");
  }
  if (command.action === "PARTIAL_CLOSE") {
    const minUnits = policy.minTradeUnits?.[command.symbol];
    const step = policy.tradeUnitSteps?.[command.symbol];
    if (!finite(minUnits) || minUnits <= 0 || !finite(step) || step <= 0) return veto("partial_close_unit_policy_missing");
    if (command.closeUnits >= position.units || command.closeUnits < minUnits) return veto("partial_close_units_out_of_range");
    const steps = command.closeUnits / step;
    if (Math.abs(steps - Math.round(steps)) > 1e-8) return veto("partial_close_unit_step_invalid");
    if (position.units - command.closeUnits < minUnits) return veto("remaining_position_below_minimum");
  }
  if (command.action === "MODIFY_SL") {
    if (!market || !finite(market.bid) || !finite(market.ask)) return veto("market_quote_unavailable");
    if (!validPrice(command.stopLoss, policy.pricePrecision?.[command.symbol])) return veto("invalid_price_precision");
    const old = position.stopLoss;
    if (!finite(old)) return veto("existing_stop_loss_unknown");
    const tighteningOnly = policy.stopLossTighteningOnly !== false;
    if (tighteningOnly && ((position.side === "BUY" && command.stopLoss < old) || (position.side === "SELL" && command.stopLoss > old))) return veto("stop_loss_cannot_be_loosened");
    if ((position.side === "BUY" && command.stopLoss >= market.bid) || (position.side === "SELL" && command.stopLoss <= market.ask)) return veto("stop_loss_wrong_side_of_market");
  }
  if (command.action === "MODIFY_TP") {
    if (!market || !finite(market.bid) || !finite(market.ask)) return veto("market_quote_unavailable");
    if (!validPrice(command.takeProfit, policy.pricePrecision?.[command.symbol])) return veto("invalid_price_precision");
    if ((position.side === "BUY" && command.takeProfit <= market.bid) || (position.side === "SELL" && command.takeProfit >= market.ask)) return veto("take_profit_wrong_side_of_market");
  }
  return allow();
}

function validPrice(price, precision) {
  if (!finite(price) || price <= 0 || !Number.isInteger(precision) || precision < 0 || precision > 10) return false;
  const scale = 10 ** precision;
  return Math.abs(price * scale - Math.round(price * scale)) < 1e-7;
}

module.exports = { validateTradeSafety, validPrice };
