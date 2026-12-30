"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("validated knowledge pattern builder excludes synthetic test outcomes", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../managers/KnowledgeManager.js"), "utf8");
  const start = source.indexOf("async _buildValidatedPatterns() {");
  const end = source.indexOf("async _buildMarketFingerprints()", start);
  const builder = source.slice(start, end);
  assert.match(builder, /COALESCE\(o\.outcome->>'testSimulation', 'false'\) <> 'true'/);
  assert.match(builder, /resolved >= VALIDATION_MIN_SAMPLE/);
});
