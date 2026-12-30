"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { createCentralLiveRuntime } = require("../integrations/central-live-runtime");

function createSqliteAdapter(raw) {
  return {
    async exec(sql) { raw.exec(sql); },
    async all(sql, ...params) { return raw.prepare(sql).all(...params); },
    async get(sql, ...params) { return raw.prepare(sql).get(...params) ?? null; },
    async run(sql, ...params) {
      const result = raw.prepare(sql).run(...params);
      return { lastInsertRowid: Number(result.lastInsertRowid), changes: result.changes };
    },
    async transaction(work) {
      raw.exec("BEGIN IMMEDIATE");
      const tx = {
        async exec(sql) { raw.exec(sql); },
        async all(sql, ...params) { return raw.prepare(sql).all(...params); },
        async get(sql, ...params) { return raw.prepare(sql).get(...params) ?? null; },
        async run(sql, ...params) {
          const result = raw.prepare(sql).run(...params);
          return { lastInsertRowid: Number(result.lastInsertRowid), changes: result.changes };
        },
      };
      try {
        const result = await work(tx);
        raw.exec("COMMIT");
        return result;
      } catch (error) {
        try { raw.exec("ROLLBACK"); } catch (_) {}
        throw error;
      }
    },
  };
}

test("central AI Core reads Knowledge and Live broker state, then sends one validated command through Live and records telemetry", async () => {
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const utcDay = nowIso.slice(0, 10);
  const dbRaw = new DatabaseSync(":memory:");
  const db = createSqliteAdapter(dbRaw);
  const calls = { reads: [], executions: 0 };
  const events = [];
  let modelRequest = null;

  Object.assign(process.env, {
    GEMINI_API_KEY: "mock-key",
    GEMINI_MODEL: "mock-model",
    AI_CORE_PRACTICE_APPROVED: "true",
    AI_CORE_LIVE_APPROVED: "false",
    RISK_PERCENT: "0.01", // legacy fraction: 1% of equity
    MAX_OPEN_TRADES: "3",
    MAX_DAILY_TRADES: "10",
  });

  try {
    dbRaw.exec(`
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        type TEXT NOT NULL,
        symbol TEXT,
        data TEXT NOT NULL
      );
      CREATE TABLE knowledge_artifacts (
        id INTEGER PRIMARY KEY,
        domain TEXT NOT NULL,
        artifact TEXT NOT NULL,
        version INTEGER NOT NULL,
        value TEXT NOT NULL,
        checksum TEXT NOT NULL,
        training_events INTEGER NOT NULL,
        confidence REAL,
        created_at TEXT NOT NULL,
        superseded_at TEXT
      );
      INSERT INTO knowledge_artifacts
        (domain, artifact, version, value, checksum, training_events, confidence, created_at, superseded_at)
      VALUES
        ('patterns', 'validated', 1, '{"patterns":[{"validated":true,"resolved":30,"expectancyPips":0.4}]}', 'test-checksum', 30, 0.8, '${nowIso}', NULL);
    `);

    global.fetch = async (url, init) => {
      assert.match(String(url), /generativelanguage\.googleapis\.com/);
      modelRequest = JSON.parse(init.body);
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          action: "OPEN_POSITION",
          rationale: "Mock end-to-end decision with validated Knowledge evidence",
          confidence: 0.9,
          side: "BUY",
          units: 1000,
          stopLoss: 1.09900,
          takeProfit: 1.10200,
          riskPercent: 0.11, // percentage points; independently calculated as 0.11%
        }) } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const symbol = "EUR_USD";
    const candles = Array.from({ length: 20 }, (_, index) => {
      const timestamp = now - (20 - index) * 300_000;
      const close = 1.10000 + index * 0.00001;
      return {
        time: new Date(timestamp).toISOString(),
        complete: true,
        mid: {
          o: (close - 0.00002).toFixed(5),
          h: (close + 0.00010).toFixed(5),
          l: (close - 0.00010).toFixed(5),
          c: close.toFixed(5),
        },
      };
    });

    const brokerPort = {
      environment: "practice",
      async getInstrumentSpecifications(symbols) {
        calls.reads.push("instrument-specifications");
        return symbols.map(item => ({
          symbol: item, pricePrecision: 5, minStopDistance: 0.0001,
          minTradeUnits: 1, tradeUnitSteps: 1, tradeable: true,
        }));
      },
      async getPrice(item) {
        calls.reads.push(`price:${item}`);
        return {
          instrument: item, status: "tradeable", time: new Date(Date.now()).toISOString(),
          bids: [{ price: "1.10000" }], asks: [{ price: "1.10010" }],
        };
      },
      async getCandles(item) { calls.reads.push(`candles:${item}`); return candles; },
      async getAccount() {
        calls.reads.push("account");
        return { id: "mock-account", balance: "1000", NAV: "1000", marginUsed: "0", marginAvailable: "1000", currency: "USD" };
      },
      async getOpenTrades() { calls.reads.push("open-trades"); return []; },
      async getClosedTrades() { return []; },
      async getTransactionCursor() { return "100"; },
      async getTransaction() { return null; },
      async getTransactionsSinceId() { return []; },
      async execute(command) {
        calls.executions += 1;
        assert.equal(command.action, "OPEN");
        assert.equal(command.symbol, symbol);
        assert.equal(command.riskPercent, 0.11);
        return {
          status: "FILLED",
          brokerResponse: {
            id: "200",
            price: "1.10010",
            units: "1000",
            tradeOpened: { tradeID: "mock-trade-001" },
          },
        };
      },
    };

    const runtime = await createCentralLiveRuntime({
      db,
      brokerPort,
      env: process.env,
      accountId: "mock-account",
      symbols: [symbol],
      timeframe: "M5",
      recordEvent: async event => {
        events.push(event);
        await db.run(
          "INSERT INTO events (ts, bot_id, type, symbol, data) VALUES (?, ?, ?, ?, ?)",
          new Date().toISOString(), "e2e-test", event.type, event.symbol || null, JSON.stringify(event),
        );
        return true;
      },
      beginCloseIntent: async () => {},
      markCloseIntentResult: async () => {},
      commitTradeClose: async () => ({ committed: true }),
      canWriteNonCritical: async () => true,
    });

    // Supply only the independently verified UTC midnight baseline required by OPEN.
    await db.run(
      `INSERT INTO ai_core_verified_day_start_baselines (account_id, utc_day, equity, observed_at, environment, source, evidence_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      "mock-account", utcDay, 1000, `${utcDay}T00:00:00.000Z`, "practice", "oanda_account_statement", `OANDA statement ${utcDay}`,
    );

    const result = await runtime.runCycle({ allowEntries: true });
    assert.equal(runtime.authority, "AI_CORE");
    assert.equal(runtime.brokerOwner, "LIVE");
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].status, "FILLED");
    assert.equal(calls.executions, 1);
    assert.ok(calls.reads.includes("instrument-specifications"));
    assert.ok(calls.reads.includes("price:EUR_USD"));
    assert.ok(calls.reads.includes("account"));
    assert.ok(modelRequest.messages[1].content.includes('"domain":"patterns"'));
    assert.ok(events.some(event => event.type === "COMMAND_SUBMITTING"));
    assert.ok(events.some(event => event.type === "trade_open" && event.authority === "AI_CORE"));
    assert.ok(events.some(event => event.type === "COMMAND_RESULT"));
    assert.ok(events.some(event => event.type === "AI_CORE_LIVE_DECISION"));
    assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM ai_core_decisions")).n), 1);
    assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM events WHERE type = 'trade_open'")).n), 1);
  } finally {
    global.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    dbRaw.close();
  }
});
