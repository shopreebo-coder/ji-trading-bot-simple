"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { confirmedCloseAndCommit } = require("../confirmed-close-commit");

test("does not commit telemetry or clear local state when broker close is not confirmed", async () => {
  const calls = [];
  await assert.rejects(
    confirmedCloseAndCommit({
      close: async () => { calls.push("close"); throw new Error("close_unknown"); },
      commit: async () => calls.push("commit"),
      cleanup: async () => calls.push("cleanup"),
      cooldown: async () => calls.push("cooldown"),
    }),
    /close_unknown/,
  );
  assert.deepEqual(calls, ["close"]);
});

test("commits telemetry before cleanup only after confirmed broker close", async () => {
  const calls = [];
  const confirmation = { transactionId: "12345" };
  const result = await confirmedCloseAndCommit({
    close: async () => { calls.push("close"); return confirmation; },
    commit: async (value) => { assert.equal(value, confirmation); calls.push("commit"); },
    cleanup: async () => calls.push("cleanup"),
    cooldown: async () => calls.push("cooldown"),
  });
  assert.equal(result, confirmation);
  assert.deepEqual(calls, ["close", "commit", "cleanup", "cooldown"]);
});

test("does not clear local state if post-fill bookkeeping fails", async () => {
  const calls = [];
  await assert.rejects(
    confirmedCloseAndCommit({
      close: async () => { calls.push("close"); return { transactionId: "12345" }; },
      commit: async () => { calls.push("commit"); throw new Error("telemetry_write_failed"); },
      cleanup: async () => calls.push("cleanup"),
    }),
    /telemetry_write_failed/,
  );
  assert.deepEqual(calls, ["close", "commit"]);
});
