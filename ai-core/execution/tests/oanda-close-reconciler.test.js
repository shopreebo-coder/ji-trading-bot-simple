"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { OandaCloseReconciler, classifyCloseTransaction } = require("../oanda-close-reconciler");

function makeDb() {
  const raw = new DatabaseSync(":memory:");
  return {
    async exec(sql) { raw.exec(sql); },
    async get(sql, ...params) { return raw.prepare(sql).get(...params) ?? null; },
    async all(sql, ...params) { return raw.prepare(sql).all(...params); },
    async run(sql, ...params) { const r = raw.prepare(sql).run(...params); return { changes: r.changes }; },
    close() { raw.close(); },
  };
}

test("full close reconciles only with matching broker fill and trade absent from open trades", async () => {
  const db = makeDb(); let commits = 0;
  const r = new OandaCloseReconciler({ db,
    getTransaction: async id => ({ id, type: "ORDER_FILL", tradesClosed: [{ tradeID: "T-1", units: "100" }] }),
    getOpenTrades: async () => [],
    commitClose: async e => { commits++; assert.equal(e.transactionId, "TX-1"); },
  });
  try {
    await r.migrate();
    assert.equal((await r.reconcileClose({ transactionId: "TX-1", tradeId: "T-1" })).status, "RECONCILED");
    assert.equal(commits, 1);
    assert.equal((await r.reconcileClose({ transactionId: "TX-1", tradeId: "T-1" })).status, "ALREADY_RECONCILED");
    assert.equal(commits, 1);
  } finally { db.close(); }
});

test("full close remains inconsistent if broker still reports trade open", async () => {
  const db = makeDb();
  const r = new OandaCloseReconciler({ db,
    getTransaction: async id => ({ id, type: "ORDER_FILL", tradesClosed: [{ tradeID: "T-1" }] }),
    getOpenTrades: async () => [{ id: "T-1" }], commitClose: async () => assert.fail("must not commit"),
  });
  try { await r.migrate(); assert.equal((await r.reconcileClose({ transactionId: "TX-2", tradeId: "T-1" })).status, "INCONSISTENT"); }
  finally { db.close(); }
});

test("partial close requires matching reduction, expected units, and trade remains open", async () => {
  assert.equal(classifyCloseTransaction({ type: "ORDER_FILL", tradeReduced: { tradeID: "T-2", units: "25" } }, "T-2", "PARTIAL", 25).confirmed, true);
  assert.equal(classifyCloseTransaction({ type: "ORDER_FILL", tradeReduced: { tradeID: "T-2", units: "20" } }, "T-2", "PARTIAL", 25).reason, "partial_close_units_mismatch");
  const db = makeDb(); let committed = false;
  const r = new OandaCloseReconciler({ db,
    getTransaction: async id => ({ id, type: "ORDER_FILL", tradeReduced: { tradeID: "T-2", units: "25" } }),
    getOpenTrades: async () => [{ id: "T-2", currentUnits: "75" }], commitClose: async () => { committed = true; },
  });
  try { await r.migrate(); assert.equal((await r.reconcileClose({ transactionId: "TX-3", tradeId: "T-2", closeKind: "PARTIAL", expectedClosedUnits: 25 })).status, "RECONCILED"); assert.equal(committed, true); }
  finally { db.close(); }
});

test("missing or wrong transaction evidence never commits", async () => {
  const db = makeDb();
  const r = new OandaCloseReconciler({ db, getTransaction: async () => ({ type: "ORDER_CREATE" }), getOpenTrades: async () => [], commitClose: async () => assert.fail("must not commit") });
  try { await r.migrate(); assert.equal((await r.reconcileClose({ transactionId: "TX-4", tradeId: "T-4" })).status, "UNCONFIRMED"); }
  finally { db.close(); }
});


test("startup recovery retries COMMITTING bookkeeping from exact broker transaction without resubmitting", async () => {
  const db = makeDb(); let attempts = 0; let brokerReads = 0;
  const r = new OandaCloseReconciler({ db,
    getTransaction: async id => { brokerReads++; return { id, type: "ORDER_FILL", tradesClosed: [{ tradeID: "T-5" }] }; },
    getOpenTrades: async () => [],
    commitClose: async () => { attempts++; if (attempts === 1) throw new Error("process_interrupted_after_broker_fill"); },
  });
  try {
    await r.migrate();
    await assert.rejects(r.reconcileClose({ transactionId: "TX-5", tradeId: "T-5" }), /process_interrupted/);
    const recovered = await r.recoverPendingCloses();
    assert.equal(recovered.scanned, 1);
    assert.equal(recovered.results[0].status, "RECONCILED");
    assert.equal(attempts, 2);
    assert.equal(brokerReads, 2);
    assert.equal((await db.get("SELECT status FROM ai_core_broker_reconciliation WHERE transaction_id = ?", "TX-5")).status, "COMMITTED");
  } finally { db.close(); }
});
