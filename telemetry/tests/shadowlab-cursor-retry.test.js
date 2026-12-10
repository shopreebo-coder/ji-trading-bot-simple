"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ShadowLabManager } = require("../managers/ShadowLabManager");

test("Shadow LAB retries a failed projection without advancing its durable cursor", async () => {
  let failProjection = true;
  let persistedCursor = 0;
  let projectionWrites = 0;
  const sourceRow = {
    id: 7,
    type: "trade_open",
    symbol: "EUR_USD",
    data: JSON.stringify({ signalId: "signal-retry-1", symbol: "EUR_USD", side: "BUY" }),
  };
  const db = {
    async get(sql) {
      if (sql.includes("SELECT data FROM events WHERE type = ?")) {
        return persistedCursor
          ? { data: JSON.stringify({ lastId: persistedCursor }) }
          : null;
      }
      return null;
    },
    async all(sql, ...params) {
      if (sql.includes("FROM events") && sql.includes("trade_open")) {
        return sourceRow.id > params[0] ? [sourceRow] : [];
      }
      return [];
    },
    async run(sql, ...params) {
      if (sql.includes("INSERT INTO shadow_signals")) {
        projectionWrites++;
        if (failProjection) throw new Error("temporary_projection_failure");
        return { changes: 1 };
      }
      if (sql.includes("INSERT INTO events")) {
        const payload = JSON.parse(params[4]);
        persistedCursor = payload.lastId;
        return { changes: 1 };
      }
      return { changes: 0 };
    },
  };
  const manager = new ShadowLabManager({
    db,
    logger: { info() {}, error() {} },
  });

  const first = await manager.reconcileOnce();
  assert.equal(first.scanned, 0);
  assert.equal(first.maxId, 0);
  assert.equal(manager.getStats().lastId, 0);
  assert.equal(persistedCursor, 0);

  failProjection = false;
  const second = await manager.reconcileOnce();
  assert.equal(second.scanned, 1);
  assert.equal(second.signals, 1);
  assert.equal(second.maxId, 7);
  assert.equal(persistedCursor, 7);
  assert.equal(projectionWrites, 2);

  const restarted = new ShadowLabManager({ db, logger: { info() {}, error() {} } });
  assert.equal(await restarted.recoverCursor(), 7);
});
