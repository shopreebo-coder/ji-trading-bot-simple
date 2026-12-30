'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createForexAICoreHost } = require('../integrations/host-adapter');

function createEngineCompatibleDb() {
  const raw = new DatabaseSync(':memory:');
  return {
    async exec(sql) { raw.exec(sql); },
    async all(sql, ...params) { return raw.prepare(sql).all(...params); },
    async get(sql, ...params) { return raw.prepare(sql).get(...params) ?? null; },
    async run(sql, ...params) {
      const result = raw.prepare(sql).run(...params);
      return { lastInsertRowid: Number(result.lastInsertRowid), changes: result.changes };
    },
    close() { raw.close(); }
  };
}

test('central AI CORE host composes against the real FOREX ENGINE DB adapter contract', async () => {
  const db = createEngineCompatibleDb();
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'forex-engine-host-'));
  try {
    await db.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, bot_id TEXT NOT NULL, type TEXT NOT NULL, symbol TEXT, data TEXT NOT NULL)`);
    await db.run('INSERT INTO events (ts, bot_id, type, symbol, data) VALUES (?, ?, ?, ?, ?)',
      '2026-12-07T10:00:00.000Z', 'BotA', 'trade_open', 'EUR_USD', JSON.stringify({ signalId: 's-1', side: 'buy', units: 100, secret: 'must-not-leak' }));
    await db.run('INSERT INTO events (ts, bot_id, type, symbol, data) VALUES (?, ?, ?, ?, ?)',
      '2026-12-07T10:15:00.000Z', 'BotA', 'trade_close', 'EUR_USD', JSON.stringify({ signalId: 's-1', profitPips: 2.5, mfe: 6, mae: -0.5 }));
    await fs.mkdir(path.join(projectRoot, 'telemetry'));
    await fs.writeFile(path.join(projectRoot, 'telemetry', 'server.js'), '// fixture host');
    await fs.writeFile(path.join(projectRoot, 'package.json'), '{"name":"fixture"}');

    const core = await createForexAICoreHost({ db, projectRoot });
    const sync = await core.tools.invoke('sync_live_experience', {});
    assert.equal(sync.inserted, 2);
    const experiences = await core.store.getTradeExperiencesForAnalysis({});
    assert.equal(experiences.length, 2);
    assert.equal(experiences[1].payload.realizedProfitPips, 2.5);
    assert.equal(experiences[1].payload.mfe, 6);
    assert.equal(experiences[0].payload.secret, undefined);
    assert.equal((await core.store.getStats()).tradeExperiences, 2);

    const project = await core.tools.invoke('inspect_engine_project', { areas: ['telemetry'] });
    assert.equal(project.readOnly, true);
    assert.ok(project.files.some(file => file.path === 'telemetry/server.js'));
    assert.equal(core.agent.constructor.name, 'AgentRuntime');
    assert.equal(core.commandLedger.constructor.name, 'DurableCommandLedger');
    assert.equal(typeof core.createRouter, 'function');
  } finally {
    db.close();
    await fs.rm(projectRoot, { recursive: true, force: true });
  }
});
