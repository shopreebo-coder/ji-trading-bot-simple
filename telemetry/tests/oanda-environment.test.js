// OANDA environment resolver contract tests; no broker credentials or network access required.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { resolveOandaEnvironment } = require("../oanda-environment");

test("Live is explicitly configured and resolves only to the Live API host", () => {
  assert.deepEqual(resolveOandaEnvironment("live"), {
    environment: "live",
    baseUrl: "https://api-fxtrade.oanda.com",
    isPractice: false,
  });
});

test("Live is explicit and resolves only to the Live API host", () => {
  assert.deepEqual(resolveOandaEnvironment("live"), {
    environment: "live",
    baseUrl: "https://api-fxtrade.oanda.com",
    isPractice: false,
  });
});

test("unknown and blank OANDA environment values fail closed", () => {
  for (const value of ["", "practise", "demo", "production", "paper", null, undefined]) {
    assert.throws(() => resolveOandaEnvironment(value), {
      message: "unsupported_oanda_environment",
    });
  }
});

test("bot uses strict environment resolver and has no permissive fallback ternary", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../index.js"), "utf8");
  assert.match(source, /resolveOandaEnvironment\(/);
  assert.match(source, /process\.env\.OANDA_ENV\s*\|\|\s*process\.env\.OANDA_ENVIRONMENT/);
  assert.doesNotMatch(source, /OANDA_ENV\s*===\s*"live"\s*\?/);
});
