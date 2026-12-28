"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { PersistentCommandLedger } = require("../execution/persistent-command-ledger");

function fakeDb() {
  const rows = new Map();
  return {
    rows,
    async exec() {},
    async run(sql, ...args) {
      if (sql.includes("INSERT INTO ai_core_command_ledger")) {
        const [messageId, decisionId, fingerprint, claimedAt, updatedAt] = args;
        if (rows.has(messageId)) return { changes: 0 };
        rows.set(messageId, { message_id: messageId, decision_id: decisionId, fingerprint, status: "CLAIMED", broker_order_id: null, result_payload: null, claimed_at: claimedAt, updated_at: updatedAt });
        return { changes: 1 };
      }
      if (sql.includes("UPDATE ai_core_command_ledger")) {
        const [status, brokerOrderId, resultPayload, updatedAt, messageId] = args;
        const row = rows.get(messageId);
        if (row) Object.assign(row, { status, broker_order_id: brokerOrderId || row.broker_order_id, result_payload: resultPayload || row.result_payload, updated_at: updatedAt });
        return { changes: row ? 1 : 0 };
      }
      throw new Error("unexpected_sql");
    },
    async get(sql, messageId) {
      const row = rows.get(messageId);
      return row ? { ...row } : null;
    }
  };
}
const command = () => ({
  messageId: "msg-1", decisionId: "decision-1", apiVersion: "1.0",
  correlationId: "corr-1", createdAt: "2026-12-28T10:00:00.000Z",
  expiresAt: "2026-12-28T10:00:10.000Z", sourceSnapshotHash: "hash",
  accountStateVersion: "v1", action: "NO_TRADE", reasonCode: "test",
  symbol: "EUR_USD", tradeId: null, side: null, units: null,
  riskPercent: null, stopLoss: null, takeProfit: null, closeUnits: null
});

test("persistent ledger claims a message once and recognizes exact duplicate", async () => {
  const ledger = new PersistentCommandLedger(fakeDb());
  await ledger.migrate();
  const first = await ledger.claim(command(), "2026-12-28T10:00:01.000Z");
  const second = await ledger.claim(command(), "2026-12-28T10:00:02.000Z");
  assert.equal(first.claimed, true);
  assert.equal(second.claimed, false);
  assert.equal(second.status, "CLAIMED");
});

test("persistent ledger rejects message id reuse with changed command", async () => {
  const ledger = new PersistentCommandLedger(fakeDb());
  await ledger.migrate();
  await ledger.claim(command());
  const changed = { ...command(), reasonCode: "different" };
  await assert.rejects(() => ledger.claim(changed), /message_id_reused_with_different_command/);
});

test("persistent ledger stores broker result and prevents terminal status reversal", async () => {
  const ledger = new PersistentCommandLedger(fakeDb());
  await ledger.migrate();
  await ledger.claim(command());
  await ledger.mark("msg-1", "CONFIRMED", { brokerOrderId: "order-9", result: { filled: true } });
  const row = await ledger.get("msg-1");
  assert.equal(row.status, "CONFIRMED");
  assert.equal(row.brokerOrderId, "order-9");
  assert.deepEqual(row.result, { filled: true });
  await assert.rejects(() => ledger.mark("msg-1", "UNKNOWN"), /terminal_command_status/);
});

test("persistent ledger rejects unknown status and unclaimed command", async () => {
  const ledger = new PersistentCommandLedger(fakeDb());
  await assert.rejects(() => ledger.mark("missing", "SENT"), /invalid_command_status/);
  await assert.rejects(() => ledger.mark("missing", "CONFIRMED"), /command_not_claimed/);
});
