"use strict";

/**
 * Run post-close bookkeeping only after the broker adapter has confirmed a fill.
 * A rejected/ambiguous broker result must leave local trade state untouched.
 */
async function confirmedCloseAndCommit({ close, commit, cleanup, cooldown }) {
  if (typeof close !== "function" || typeof commit !== "function") {
    throw new TypeError("close_and_commit_requires_close_and_commit_functions");
  }

  const confirmation = await close();
  await commit(confirmation);
  if (typeof cleanup === "function") await cleanup(confirmation);
  if (typeof cooldown === "function") await cooldown(confirmation);
  return confirmation;
}

module.exports = { confirmedCloseAndCommit };
