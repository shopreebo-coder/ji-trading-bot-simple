"use strict";

const OANDA_ENDPOINTS = Object.freeze({
  practice: "https://api-fxpractice.oanda.com",
  live: "https://api-fxtrade.oanda.com",
});

function resolveOandaEnvironment(rawValue = "practice") {
  const environment = String(rawValue ?? "").trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(OANDA_ENDPOINTS, environment)) {
    throw new Error("unsupported_oanda_environment");
  }
  return {
    environment,
    baseUrl: OANDA_ENDPOINTS[environment],
    isPractice: environment === "practice",
  };
}

module.exports = { resolveOandaEnvironment, OANDA_ENDPOINTS };
