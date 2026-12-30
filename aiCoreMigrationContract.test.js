"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { MIGRATIONS } = require("../../migrations/autoMigrate");

test("AI Core verified NAV baseline migration is registered last and additive", () => {
  const file = "007_ai_core_verified_day_start_baselines.sql";
  assert.equal(MIGRATIONS[MIGRATIONS.length - 1], file);
  const sql = fs.readFileSync(path.join(__dirname, "../../migrations", file), "utf8");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS ai_core_verified_day_start_baselines/);
  assert.match(sql, /PRIMARY KEY \(account_id, utc_day, environment\)/);
  assert.doesNotMatch(sql, /\b(DROP|TRUNCATE|DELETE FROM)\b/i);
});
