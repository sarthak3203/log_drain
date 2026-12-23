import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';

const root = path.resolve(__dirname, '../..');
const nativeRequire = createRequire(path.join(root, 'package.json'));
const ts = nativeRequire('typescript');
export const PROJECT = '11111111-1111-4111-8111-111111111111';
export const OTHER_PROJECT = '22222222-2222-4222-8222-222222222222';

// An instrumented list/lease double: never connects to Redis or reads .env.
// Command counts are test observations, not Upstash billing measurements.
export class TestRedis {
  lists = new Map<string, string[]>();
  strings = new Map<string, string>();
  locks = new Map<string, { value: string; until: number }>();
  commands: Record<string, number> = {};
  topLevel = 0;
  private internalDepth = 0;
  failPush = false;
  private count(command: string) { this.commands[command] = (this.commands[command] || 0) + 1; if (!this.internalDepth) this.topLevel++; }
  resetCounts() { this.commands = {}; this.topLevel = 0; }
  get total() { return Object.values(this.commands).reduce((a, b) => a + b, 0); }
  list(key: string) { return this.lists.get(key) || []; }
  value(key: string) {
    if (this.strings.has(key)) return this.strings.get(key)!;
    const lock = this.locks.get(key);
    return lock && lock.until > Date.now() ? lock.value : null;
  }
  async exists(...keys: string[]) { this.count('EXISTS'); return keys.filter(k => this.list(k).length || this.value(k)).length; }
  async get(key: string) { this.count('GET'); return this.value(key); }
  async rpush(key: string, ...values: string[]) {
    this.count('RPUSH');
    if (this.failPush) throw new Error('Injected Redis failure');
    const list = this.list(key); list.push(...values); this.lists.set(key, list); return list.length;
  }
  async lpop(key: string, count: number) { this.count('LPOP'); return this.list(key).splice(0, count); }
  async lrange(key: string, start: number, end: number) { this.count('LRANGE'); return this.list(key).slice(start, end + 1); }
  async lmove(source: string, dest: string, from: string, to: string) {
    this.count('LMOVE');
    const input = this.list(source);
    const value = from === 'right' ? input.pop() : input.shift();
    if (value === undefined) return null;
    const output = this.list(dest);
    if (to === 'left') output.unshift(value); else output.push(value);
    this.lists.set(dest, output); return value;
  }
  async lrem(key: string, count: number, raw: string) {
    this.count('LREM'); const list = this.list(key); let removed = 0;
    while (removed < count) { const index = list.indexOf(raw); if (index < 0) break; list.splice(index, 1); removed++; }
    return removed;
  }
  async set(key: string, value: string, options: { px: number }) {
    this.count('SET'); if (this.value(key)) return null;
    this.locks.set(key, { value, until: Date.now() + options.px }); return 'OK';
  }
  async eval(script: string, keys: string[], args: Array<string | number>): Promise<any> {
    this.count('EVAL');
    this.internalDepth++;
    try {
    const markAnomalies = () => {
      this.count('GET');
      const key = keys[keys.length - 1];
      const previous = this.strings.get(key);
      const since = Math.min(Number(args[1]), previous ? JSON.parse(previous).since : Infinity);
      this.count('SET'); this.strings.set(key, JSON.stringify({ since, generation: args[2] }));
    };
    if (script.includes('logdrain:mark-anomalies')) { markAnomalies(); return null; }
    if (script.includes("LLEN")) { this.count('LLEN'); this.count('LLEN'); return this.list(keys[0]).length + this.list(keys[1]).length; }
    this.count('GET');
    const owned = this.value(keys[0]) === args[0];
    if (script.includes('QUEUE_LEASE_LOST') && !owned) throw new Error('QUEUE_LEASE_LOST');
    if (script.includes('logdrain:complete-anomalies')) {
      this.count('GET');
      if (this.strings.get(keys[1]) !== args[1]) return 0;
      this.count('DEL'); this.strings.delete(keys[1]); return 1;
    }
    if (script.includes('logdrain:ack-embeddings')) {
      markAnomalies();
      let removed = 0; for (const raw of args.slice(3)) removed += await this.lrem(keys[1], 1, String(raw)); return removed;
    }
    if (script.includes('logdrain:move')) {
      const result: string[] = [];
      let bytes = 1024;
      for (let i = 0; i < Number(args[3]); i++) {
        const raw = await this.lmove(keys[1], keys[2], String(args[1]), String(args[2]));
        if (raw === null) break;
        if (args[4] === 'discard') continue;
        const size = Buffer.byteLength(JSON.stringify(raw)) + 1;
        if (result.length && bytes + size > 8 * 1024 * 1024) {
          await this.lmove(keys[2], keys[1], String(args[2]), String(args[1])); break;
        }
        result.push(raw); bytes += size;
      }
      return result;
    }
    if (script.includes('logdrain:ack')) {
      let removed = 0; for (const raw of args.slice(1)) removed += await this.lrem(keys[1], 1, String(raw)); return removed;
    }
    if (script.includes('logdrain:dead-letter')) {
      await this.rpush(keys[2], JSON.stringify({ queue: keys[1], raw: args[1], error: args[2], failed_at: args[3] })); return this.lrem(keys[1], 1, String(args[1]));
    }
    if (script.includes('logdrain:read')) {
      const items = await this.lrange(keys[1], 0, Number(args[1]) - 1); const result: string[] = []; let bytes = 1024;
      for (const raw of items) { const size = Buffer.byteLength(JSON.stringify(raw)) + 1; if (result.length && bytes + size > 8 * 1024 * 1024) break; result.push(raw); bytes += size; }
      return result;
    }
    if (script.includes('PEXPIRE')) {
      if (owned) { this.count('PEXPIRE'); this.locks.get(keys[0])!.until = Date.now() + Number(args[1]); } return owned ? 1 : 0;
    }
    if (script.includes('DEL')) { if (owned) { this.count('DEL'); this.locks.delete(keys[0]); } return owned ? 1 : 0; }
    throw new Error('Unknown test Lua script');
    } finally { this.internalDepth--; }
  }
  pipeline() {
    const jobs: Array<() => Promise<unknown>> = [];
    const pipeline = {
      rpush: (key: string, ...values: string[]) => { jobs.push(() => this.rpush(key, ...values)); return pipeline; },
      lmove: (a: string, b: string, c: string, d: string) => { jobs.push(() => this.lmove(a, b, c, d)); return pipeline; },
      lrem: (key: string, count: number, raw: string) => { jobs.push(() => this.lrem(key, count, raw)); return pipeline; },
      exec: async () => { const results = []; for (const job of jobs) results.push(await job()); return results; },
    }; return pipeline;
  }
  async close() {}
}

export function createHarness(options: { revision?: string; query?: (sql: string, params?: any[]) => Promise<any[]>; beforeQuery?: (sql: string, params: any[]) => void; modules?: Record<string, unknown>; runtime?: { process?: unknown; setTimeout?: unknown; clearTimeout?: unknown; setInterval?: unknown; clearInterval?: unknown } } = {}) {
  const redis = new TestRedis();
  const rows = new Map<string, any>();
  const statements: string[] = [];
  const provider = { calls: 0, fail: false, wait: undefined as undefined | (() => Promise<void>) };
  const query = async (sql: string, params: any[] = []): Promise<any[]> => {
    statements.push(sql);
    options.beforeQuery?.(sql, params);
    if (options.query) return options.query(sql, params);
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return [];
    if (sql.includes('INSERT INTO logs')) {
      const result = [];
      for (let i = 0; i < params.length; i += 7) {
        const [ingestion_id, project_id, level, message, service, timestamp, metadata] = params.slice(i, i + 7);
        const key = project_id + ':' + ingestion_id;
        const row = rows.get(key) || { id: String(rows.size + 1), ingestion_id, project_id, level, message, service, timestamp, metadata, embedding: null };
        rows.set(key, row); result.push(row);
      } return result;
    }
    if (sql.includes('jsonb_populate_recordset') && sql.includes('UPDATE logs')) {
      const updates = JSON.parse(params[0]); const result = [];
      for (const item of updates) for (const row of rows.values()) if (row.id === String(item.id) && row.project_id === item.project_id && !row.embedding) {
        row.embedding = item.embedding; result.push({ id: row.id, project_id: row.project_id });
      } return result;
    }
    if (sql.includes('UPDATE logs SET embedding')) {
      for (const row of rows.values()) if (row.id === String(params[1]) && row.project_id === params[2]) row.embedding = params[0]; return [];
    }
    if (sql.includes('jsonb_to_recordset')) {
      const jobs = JSON.parse(params[0]);
      return [...rows.values()].filter(row => jobs.some((j: any) => String(j.id) === row.id && j.project_id === row.project_id))
        .map(row => ({ ...row, embedded: row.embedding !== null }));
    }
    throw new Error('Unhandled fixture SQL: ' + sql.slice(0, 70));
  };
  const db = { connect: async () => ({ query: async (sql: string, params?: any[]) => ({ rows: await query(sql, params) }), release() {} }), end: async () => {} };
  const cache = new Map<string, any>();
  function load(relative: string): any {
    let filename = path.resolve(root, 'src', relative);
    if (!path.extname(filename)) filename = fs.existsSync(filename + '.ts') ? filename + '.ts' : path.join(filename, 'index.ts');
    const moduleName = path.relative(path.join(root, 'src'), filename).replace(/\\/g, '/');
    if (options.modules && moduleName in options.modules) return options.modules[moduleName];
    if (filename === path.join(root, 'src/db/index.ts')) return { db, query };
    if (filename === path.join(root, 'src/services/embedding.ts')) return {
      getBatchEmbeddings: async (messages: string[]) => {
        provider.calls++; if (provider.wait) await provider.wait(); if (provider.fail) throw new Error('Injected provider failure');
        return messages.map(() => Array(1536).fill(0.01));
      },
    };
    if (cache.has(filename)) return cache.get(filename).exports;
    const relativeFile = path.relative(path.dirname(root), filename).replace(/\\/g, '/');
    const source = options.revision ? execFileSync('git', ['--no-optional-locks', 'show', options.revision + ':' + relativeFile], { cwd: root, encoding: 'utf8' }) : fs.readFileSync(filename, 'utf8');
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText;
    const module = { exports: {} as any }; cache.set(filename, module);
    const requireFixture = (id: string): any => {
      if (options.modules && id in options.modules) return options.modules[id];
      if (id === 'dotenv/config') return {};
      if (id === 'redis') return { createClient: () => ({ on() {}, isOpen: false }) };
      if (id === '@upstash/redis') return { Redis: { fromEnv: () => ({}) } };
      return id.startsWith('.') ? load(path.relative(path.join(root, 'src'), path.resolve(path.dirname(filename), id))) : nativeRequire(id);
    };
    const compiled = vm.runInThisContext('(function(require,module,exports,__filename,__dirname,process,setTimeout,clearTimeout,setInterval,clearInterval){' + code + '\n})', { filename });
    compiled(requireFixture, module, module.exports, filename, path.dirname(filename), options.runtime?.process || process, options.runtime?.setTimeout || setTimeout, options.runtime?.clearTimeout || clearTimeout, options.runtime?.setInterval || setInterval, options.runtime?.clearInterval || clearInterval);
    if (filename === path.join(root, 'src/redis/index.ts')) module.exports.redis = redis;
    return module.exports;
  }
  return { redis, rows, statements, provider, db, query, load };
}

export class ManualClock {
  now = 0;
  private id = 0;
  timers = new Map<number, { at: number; callback: () => void; interval?: number }>();
  private add = (callback: () => void, ms: number, interval?: number) => {
    const id = ++this.id; this.timers.set(id, { at: this.now + ms, callback, interval }); return id;
  };
  runtime = {
    setTimeout: (callback: () => void, ms: number) => this.add(callback, ms),
    clearTimeout: (id: number) => { this.timers.delete(id); },
    setInterval: (callback: () => void, ms: number) => this.add(callback, ms, ms),
    clearInterval: (id: number) => { this.timers.delete(id); },
  };
  async advance(ms: number) {
    const end = this.now + ms;
    while (true) {
      const next = [...this.timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next; this.now = timer.at;
      if (timer.interval) timer.at += timer.interval; else this.timers.delete(id);
      timer.callback(); await new Promise(resolve => setImmediate(resolve));
    }
    this.now = end;
  }
}

async function serve(app: any) {
  const server: any = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

// Opt-in SQL integration checks. The fixture has TEMP tables and a frozen NOW()
// within one transaction, so old/new window boundaries are directly comparable.
export async function verifyLocalSql() {
  const fixture = await localSqlFixture();
  const express = nativeRequire('express');
  const current = createHarness({ query: fixture.query });
  const before = createHarness({ revision: '70d9c62', query: fixture.query });
  const app = express(); app.use(express.json());
  app.use('/old', before.load('routes/stats').default);
  app.use('/new', current.load('routes/stats').default);
  app.use('/new', current.load('routes/logs').default);
  app.use('/new', current.load('routes/alerts').default);
  const http = await serve(app);
  const headers = { authorization: 'Bearer ' + fixture.rawKey, 'content-type': 'application/json' };
  const checks: string[] = [];
  const stats = async (prefix: string, hours: string) => {
    const response = await fetch(http.url + `/${prefix}/stats?hours=${hours}`, { headers });
    assert.equal(response.status, 200); return response.json();
  };
  const canonical = (data: any): any => {
    if (Array.isArray(data)) return data.map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    if (data && typeof data === 'object') return Object.fromEntries(Object.keys(data).sort().map(key => [key, canonical(data[key])]));
    return data;
  };
  try {
    for (const hours of ['24', '48', '1', '168', '999', '0', '-1', 'invalid']) {
      assert.deepEqual(canonical(await stats('new', hours)), canonical(await stats('old', hours)));
    }
    checks.push('old/new stats equality: 8 windows, NULL service, string counts, precision, ordering within hour unspecified');
    const get = async (endpoint: string, init?: RequestInit) => {
      const response = await fetch(http.url + '/new/' + endpoint, { headers, ...init });
      const body: any = await response.json(); return { status: response.status, body };
    };
    const original = await get('logs');
    assert.equal(original.status, 200);
    assert.equal(original.body.logs.length, 50);
    const wrongProject = await get('logs?cursor=20001&limit=200');
    const otherIds = new Set((await fixture.query('SELECT id FROM logs WHERE project_id = $1', [OTHER_PROJECT])).map((row: any) => row.id));
    assert(wrongProject.body.logs.every((row: any) => !otherIds.has(row.id)));
    checks.push('log retrieval project isolation with manipulated cursor');
    const summary: any = await stats('new', '24');
    const [expected] = await fixture.query("SELECT COUNT(*)::text AS total FROM logs WHERE project_id = $1 AND timestamp > NOW() - INTERVAL '24 hours'", [PROJECT]);
    assert.equal(summary.project_error_rate_24h.total, expected.total);
    assert.equal(summary.volume_by_hour.reduce((total: number, row: any) => total + Number(row.count), 0), Number(expected.total));
    checks.push('stats summary and chart counts independently project-scoped');
    assert.equal((await get('services')).status, 200);
    assert.equal((await get('alerts')).status, 200);
    const invalid = await get('logs', { method: 'POST', body: JSON.stringify([{ message: 'valid' }, { message: 42 }]) });
    assert.equal(invalid.status, 400); assert.equal(current.redis.list('log_buffer').length, 0);
    const accepted = await get('logs', { method: 'POST', body: JSON.stringify([{ message: 'safe', metadata: { ok: true } }]) });
    assert.equal(accepted.status, 202); assert.equal(accepted.body.accepted, 1);
    checks.push('mixed invalid ingestion rejected before any queue write; valid ingestion accepted');
    const statementsPerRefresh: number[] = [];
    let warmRefreshStatements = 0;
    for (const revision of ['70d9c62', undefined]) {
      const h = createHarness({ revision, query: fixture.query }); const dashboard = express();
      dashboard.use(h.load('routes/stats').default); dashboard.use(h.load('routes/logs').default); dashboard.use(h.load('routes/alerts').default);
      const listener = await serve(dashboard);
      try {
        await fixture.pool.query('UPDATE api_keys SET last_used = NULL');
        for (const endpoint of ['stats', 'logs', 'services', 'alerts']) {
          const result = await fetch(listener.url + '/' + endpoint, { headers }); assert.equal(result.status, 200); await result.arrayBuffer();
        }
        await fixture.pool.query('SELECT 1'); statementsPerRefresh.push(h.statements.length);
        if (!revision) {
          h.statements.length = 0;
          for (const endpoint of ['stats', 'logs', 'services', 'alerts']) {
            const result = await fetch(listener.url + '/' + endpoint, { headers }); assert.equal(result.status, 200); await result.arrayBuffer();
          }
          await fixture.pool.query('SELECT 1'); warmRefreshStatements = h.statements.length;
        }
      } finally { await listener.close(); }
    }
    assert.deepEqual(statementsPerRefresh, [15, 9]); assert.equal(warmRefreshStatements, 8);
    await fixture.pool.query('DELETE FROM logs');
    assert.deepEqual(canonical(await stats('new', '24')), canonical(await stats('old', '24')));
    checks.push('empty stats types and defaults preserved');
    // The composite UPDATE is exercised with a TEXT embedding column here;
    // vector(1536) input conversion still requires a pgvector-enabled fixture.
    const inserted = await fixture.query(`INSERT INTO logs(project_id,message,timestamp) VALUES ($1,'bulk fixture',NOW()) RETURNING id`, [PROJECT]);
    await current.redis.rpush('embedding_queue', JSON.stringify({ log_id: inserted[0].id, project_id: PROJECT, message: 'stale' }));
    await current.load('workers/embeddingWorker').processEmbeddings();
    const [embedded] = await fixture.query('SELECT embedding FROM logs WHERE id = $1', [inserted[0].id]);
    assert.equal(JSON.parse(embedded.embedding).length, 1536); assert.equal(current.redis.list('embedding_queue').length, 0);
    checks.push('bulk embedding UPDATE and scoped completion read on real PostgreSQL (TEXT vector fixture)');
    await fixture.pool.query('UPDATE api_keys SET revoked = TRUE');
    assert.equal((await get('stats')).status, 401);
    assert.equal((await get('logs', { method: 'POST', body: JSON.stringify({ message: 'revoked' }) })).status, 401);
    checks.push('API-key revocation effective on next read and ingestion request');
    return { checks, sqlStatementsPerDashboardRefresh: { original: statementsPerRefresh[0], firstAfterThrottleExpires: statementsPerRefresh[1], warm: warmRefreshStatements } };
  } finally { await http.close(); await fixture.close(); }
}

export function buffered(index: number, project = PROJECT) {
  return JSON.stringify({ ingestion_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, project_id: project, level: 'INFO', message: 'Fixture event ' + index, service: 'fixture', timestamp: '2026-12-01T12:00:00.000Z', metadata: { event_id: index } });
}

// Called only by the existing benchmark script's explicit --isolated mode.
export async function measureQueue(revision?: string, localSql = false) {
  const fixture = localSql ? await localSqlFixture(0) : undefined;
  try {
  const h = createHarness({ revision, query: fixture?.query });
  const flush = h.load('workers/flushWorker').flushLogs;
  const embed = h.load('workers/embeddingWorker').processEmbeddings;
  const entries = Array.from({ length: 1000 }, (_, i) => buffered(i + 1));
  h.redis.resetCounts();
  const start = performance.now();
  const push = h.load('redis');
  if (push.pushQueueItems) await push.pushQueueItems('log_buffer', entries);
  else { const pipeline = h.redis.pipeline(); entries.forEach(raw => pipeline.rpush('log_buffer', raw)); await pipeline.exec(); }
  for (let i = 0; i < 2; i++) await flush();
  const persistenceMs = performance.now() - start;
  for (let i = 0; i < 10; i++) await embed();
  const completionMs = performance.now() - start;
  const counts = fixture ? (await fixture.query('SELECT COUNT(*)::int AS persisted, COUNT(*) FILTER (WHERE embedding IS NOT NULL)::int AS embedded FROM logs'))[0] : { persisted: h.rows.size, embedded: [...h.rows.values()].filter(r => r.embedding).length };
  const result = { fixture: fixture ? 'real loopback PostgreSQL 17, TEXT embedding column, instrumented Redis double, deterministic embedding provider' : 'instrumented in-memory Redis/database; deterministic embedding provider', accepted: 1000, ...counts, providerCalls: h.provider.calls, commands: { ...h.redis.commands }, topLevelCommands: h.redis.topLevel, sqlStatements: h.statements.length, persistenceMs, completionMs };
  // LUA-internal moves/removals are counted by the double too. Keep the raw
  // breakdown; the benchmark reports total operations, not provider billing.
  const clock = new ManualClock();
  const idle = createHarness({ revision, runtime: clock.runtime, query: async () => [], modules: {
    axios: { get: async () => ({}), post: async () => ({ data: { results: [], anomalies_found: 0 } }) },
    'routes/alerts.ts': { fireAlert: async () => {} },
  } });
  const stops = [idle.load('workers/flushWorker').startFlushWorker(), idle.load('workers/embeddingWorker').startEmbeddingWorker(), idle.load('workers/anomalyWorker').startAnomalyWorker()];
  await clock.advance(600_000); idle.redis.resetCounts(); idle.statements.length = 0;
  await clock.advance(3_600_000);
  await Promise.all(stops.map(stop => stop()));
  return { ...result, redisOperations: h.redis.total, idleMeasurementMinutes: 60, idleTopLevelCommands: idle.redis.topLevel, idleScheduledCycleOperations: idle.redis.total, idleOperationsPerMinute: idle.redis.total / 60, idleSqlStatements: idle.statements.length, idleBreakdown: idle.redis.commands };
  } finally { await fixture?.close(); }
}

export async function localSqlFixture(seedRows = 20000, vector = false) {
  const { Pool } = nativeRequire('pg');
  const bcrypt = nativeRequire('bcrypt');
  const { randomUUID } = nativeRequire('node:crypto');
  // This explicit loopback-only, passwordless test role never uses DATABASE_URL.
  const pool = new Pool({ host: '127.0.0.1', port: 55489, database: 'postgres', user: 'logdrain_test', max: 1, connectionTimeoutMillis: 2000 });
  const rawKey = 'log_' + randomUUID().replace(/-/g, '');
  try {
    await pool.query('BEGIN');
    if (vector) await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
    await pool.query(`CREATE TEMP TABLE logs (
      id BIGSERIAL PRIMARY KEY, ingestion_id UUID DEFAULT gen_random_uuid(), project_id UUID NOT NULL,
      level VARCHAR(10), message TEXT NOT NULL, service VARCHAR(100), timestamp TIMESTAMPTZ NOT NULL,
      metadata JSONB, embedding ${vector ? 'vector(1536)' : 'TEXT'}, anomaly_score FLOAT, is_anomaly BOOLEAN DEFAULT FALSE,
      fts_vector TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', coalesce(message, '') || ' ' || coalesce(service, '') || ' ' || coalesce(level, ''))) STORED,
      UNIQUE(project_id, ingestion_id));
      CREATE TEMP TABLE api_keys (id UUID DEFAULT gen_random_uuid(), project_id UUID, key_hash TEXT, key_prefix TEXT, name TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), last_used TIMESTAMPTZ, revoked BOOLEAN DEFAULT FALSE);
      CREATE TEMP TABLE alert_rules (id UUID DEFAULT gen_random_uuid(), project_id UUID, name TEXT, condition JSONB, service TEXT, notify_url TEXT, notify_email TEXT, active BOOLEAN DEFAULT TRUE, created_at TIMESTAMPTZ DEFAULT NOW());
      CREATE TEMP TABLE alert_events (id UUID DEFAULT gen_random_uuid(), rule_id UUID, project_id UUID, fired_at TIMESTAMPTZ DEFAULT NOW(), details JSONB);`);
    await pool.query('INSERT INTO api_keys(project_id,key_hash,key_prefix) VALUES($1,$2,$3)', [PROJECT, await bcrypt.hash(rawKey, 10), rawKey.slice(0, 12)]);
    await pool.query(`INSERT INTO logs(project_id,level,message,service,timestamp,metadata,is_anomaly)
      SELECT CASE WHEN g % 3 = 0 THEN $2::uuid ELSE $1::uuid END,
        CASE WHEN g % 5 = 0 THEN 'ERROR' ELSE 'INFO' END, 'Local fixture ' || g,
        CASE WHEN g % 17 = 0 THEN NULL ELSE 'service-' || (g % 7) END,
        NOW() - ((g % 96) + 0.5) * INTERVAL '30 minutes', '{}'::jsonb, g % 11 = 0
      FROM generate_series(1,$3::int) g`, [PROJECT, OTHER_PROJECT, seedRows]);
    return { pool, rawKey, query: async (sql: string, params?: any[]) => (await pool.query(sql, params)).rows,
      close: async () => { await pool.query('ROLLBACK'); await pool.end(); } };
  } catch (error) { await pool.end(); throw error; }
}

export async function measureApi(revision?: string) {
  const fixture = await localSqlFixture();
  const express = nativeRequire('express');
  const autocannon = nativeRequire('autocannon');
  const h = createHarness({ revision, query: fixture.query });
  const app = express();
  app.use(express.json());
  app.use('/api/v1', h.load('routes/stats').default);
  const server: any = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/v1/stats?hours=48`;
    const headers = { authorization: 'Bearer ' + fixture.rawKey };
    for (let i = 0; i < 3; i++) { const response = await fetch(url, { headers }); assert.equal(response.status, 200); await response.arrayBuffer(); }
    h.statements.length = 0;
    const samples: number[] = [];
    const statuses: Record<number, number> = {};
    const result: any = await new Promise((resolve, reject) => {
      const run = autocannon({ url, headers, connections: 2, pipelining: 1, amount: 60, overallRate: 20 }, (error: Error, data: any) => error ? reject(error) : resolve(data));
      run.on('response', (_client: unknown, status: number, _bytes: number, elapsed: number) => {
        statuses[status] = (statuses[status] || 0) + 1;
        if (status === 200) samples.push(elapsed);
      });
    });
    await fixture.pool.query('SELECT 1'); // Wait for any asynchronous last_used update.
    samples.sort((a, b) => a - b);
    const percentile = (p: number) => samples.length ? samples[Math.ceil(p * samples.length) - 1] : null;
    return { fixture: 'PostgreSQL 17 temporary tables, 20000 synthetic logs, real bcrypt, loopback HTTP; no pgvector or managed services', warmupRequests: 3, connections: 2, offeredRate: 20, responseSamples: samples.length, statuses, p50Ms: percentile(.5), p95Ms: percentile(.95), errors: result.errors, timeouts: result.timeouts, sqlStatements: h.statements.length, sqlPerRequest: h.statements.length / samples.length };
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await fixture.close(); }
}

if (require.main === module) {
  test('worker shutdown stops schedules, drains workers and retention, then closes clients; deadline is bounded', async () => {
    for (const forceDeadline of [false, true]) {
      const handlers: Record<string, () => void> = {};
      let deadline: (() => void) | undefined;
      let cronCallback!: () => void;
      let releaseWorker!: () => void; let releaseRetention!: () => void;
      const workerWork = new Promise<void>(resolve => { releaseWorker = resolve; });
      const retentionWork = new Promise<void>(resolve => { releaseRetention = resolve; });
      let stopped = 0; let cronStopped = 0; let closed = 0;
      let exited!: (code: number) => void; const exit = new Promise<number>(resolve => { exited = resolve; });
      const h = createHarness({
        query: async () => { await retentionWork; return []; },
        modules: {
          'workers/flushWorker.ts': { startFlushWorker: () => async () => { stopped++; await workerWork; } },
          'workers/embeddingWorker.ts': { startEmbeddingWorker: () => async () => { stopped++; } },
          'workers/anomalyWorker.ts': { startAnomalyWorker: () => async () => { stopped++; } },
          'node-cron': { schedule: (_schedule: string, callback: () => void) => { cronCallback = callback; return { stop: () => { cronStopped++; } }; } },
        },
        runtime: {
          process: { env: {}, on: (signal: string, handler: () => void) => { handlers[signal] = handler; }, exit: (code: number) => { exited(code); } },
          setTimeout: (callback: () => void, ms: number) => { assert.equal(ms, 30000); deadline = callback; return 1; },
          clearTimeout: () => { deadline = undefined; },
        },
      });
      h.db.end = async () => { closed++; }; h.redis.close = async () => { closed++; };
      h.load('workers/index'); cronCallback(); handlers.SIGTERM(); handlers.SIGINT();
      assert.equal(stopped, 3); assert.equal(cronStopped, 1); assert.equal(closed, 0);
      if (forceDeadline) {
        deadline!(); assert.equal(await exit, 1); assert.equal(closed, 0);
        // No actual process is killed in this test. Release its deferred fixtures.
        releaseWorker(); releaseRetention();
      } else {
        releaseWorker(); await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, 0);
        releaseRetention(); assert.equal(await exit, 0); assert.equal(closed, 2); assert.equal(deadline, undefined);
      }
    }
  });

  test('search contracts, server SSE errors and disconnect cancellation use the existing routes', { timeout: 5000 }, async () => {
    const express = nativeRequire('express');
    let behavior = 'normal'; let started!: () => void; let sawAbort!: () => void;
    const providerStarted = new Promise<void>(resolve => { started = resolve; });
    const providerAborted = new Promise<void>(resolve => { sawAbort = resolve; });
    const result = { answer: 'fixture answer', severity: 'low', affected_services: ['fixture'], error_count: 0, time_range: { start: null, end: null }, summary: 'fixture', recommendations: [] };
    const h = createHarness({ modules: {
      'middleware/apiKey.ts': { apiKeyAuth: (req: any, _res: any, next: () => void) => { req.project_id = PROJECT; next(); } },
      'services/hybridRetriever.ts': { LogHybridRetriever: class {
        constructor(options: any) { assert.equal(options.projectId, PROJECT); }
        async invoke() {
          if (behavior === 'error') throw new Error('Injected retrieval failure');
          if (behavior === 'empty') return [];
          return [{ pageContent: 'evidence', metadata: { id: '1', service: 'fixture', level: 'INFO' } }];
        }
      } },
      'services/llm.ts': {
        generateSearchAnswer: async () => 'fixture answer',
        generateStructuredAnswer: async (_query: string, _logs: any[], signal: AbortSignal) => { assert(!signal.aborted); return result; },
        streamSearchAnswer: async (_query: string, _logs: any[], onChunk: (text: string) => void, signal: AbortSignal) => {
          assert(!signal.aborted); onChunk('fixture answer');
          if (behavior === 'waiting') {
            started(); await new Promise<void>(resolve => signal.addEventListener('abort', () => { sawAbort(); resolve(); }, { once: true }));
            signal.throwIfAborted();
          }
        },
      },
    } });
    const app = express(); app.use(h.load('routes/search').default); const http = await serve(app);
    try {
      const structured = await fetch(http.url + '/search/structured?q=test&mode=keyword');
      assert.equal(structured.status, 200); const body: any = await structured.json();
      assert.deepEqual(body.structured, result); assert.equal(body.logs_searched, 1); assert.equal(body.mode, 'keyword');
      const stream = await (await fetch(http.url + '/search/stream?q=test')).text();
      assert.match(stream, /event: logs/); assert.match(stream, /event: chunk/); assert.match(stream, /event: done/);
      behavior = 'empty'; const empty = await (await fetch(http.url + '/search/stream?q=test')).text();
      assert.match(empty, /"logs_searched":0/);
      behavior = 'error'; const failure = await (await fetch(http.url + '/search/stream?q=test')).text();
      assert.match(failure, /event: error/); assert.doesNotMatch(failure, /event: done/);
      behavior = 'waiting'; const controller = new AbortController();
      const response = await fetch(http.url + '/search/stream?q=test', { signal: controller.signal });
      await providerStarted; controller.abort(); await response.body?.cancel().catch(() => undefined); await providerAborted;
    } finally { await http.close(); }
  });

  test('claim payloads are byte bounded and recovery preserves FIFO for large records', async () => {
    const h = createHarness(); const { withQueueLease, MOVE_QUEUE } = h.load('redis');
    const values = Array.from({ length: 30 }, (_, i) => String(i).padStart(2, '0') + 'x'.repeat(400000));
    await h.redis.rpush('log_processing', ...values);
    let claimed: string[] = [];
    await withQueueLease('test_lock', 120000, async (lease: any) => {
      await lease.run(MOVE_QUEUE, ['log_processing', 'log_buffer'], ['right', 'left', 500, 'discard']);
      assert.deepEqual(h.redis.list('log_buffer'), values);
      claimed = await lease.run(MOVE_QUEUE, ['log_buffer', 'log_processing'], ['left', 'right', 500]);
    });
    assert(claimed.length > 0 && claimed.length < values.length);
    assert.deepEqual(claimed, values.slice(0, claimed.length));
    assert.deepEqual(h.redis.list('log_buffer'), values.slice(claimed.length));
    assert.deepEqual(h.redis.list('log_processing'), claimed);
  });

  test('invalid vectors never update or acknowledge jobs', async () => {
    const h = createHarness({ modules: { 'services/embedding.ts': { getBatchEmbeddings: async () => [[NaN]] } } });
    await h.redis.rpush('log_buffer', buffered(1)); await h.load('workers/flushWorker').flushLogs();
    await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal(h.redis.list('embedding_queue').length, 1); assert.equal([...h.rows.values()][0].embedding, null);
  });

  test('empty queues use one native check each and do not acquire locks', async () => {
    const h = createHarness();
    await h.load('workers/flushWorker').flushLogs(); await h.load('workers/embeddingWorker').processEmbeddings();
    assert.deepEqual(h.redis.commands, { EXISTS: 2 }); assert.equal(h.statements.length, 0);
  });

  test('a restarted embedding consumer waits for the crashed owner lease to expire', async () => {
    const original = createHarness();
    await original.redis.rpush('log_buffer', buffered(1)); await original.load('workers/flushWorker').flushLogs();
    original.redis.locks.set('log_embedding_worker_lock', { value: 'crashed owner', until: Date.now() + 120000 });
    const restarted = createHarness(); restarted.redis.lists = original.redis.lists; restarted.redis.locks = original.redis.locks;
    for (const [key, row] of original.rows) restarted.rows.set(key, row);
    await restarted.load('workers/embeddingWorker').processEmbeddings();
    assert.equal(restarted.provider.calls, 0); assert.equal(restarted.redis.list('embedding_queue').length, 1);
    restarted.redis.locks.get('log_embedding_worker_lock')!.until = Date.now() - 1;
    await restarted.load('workers/embeddingWorker').processEmbeddings();
    assert.equal(restarted.provider.calls, 1); assert.equal(restarted.redis.list('embedding_queue').length, 0);
  });

  test('acknowledgement cannot remove records after lease ownership changes', async () => {
    const h = createHarness(); const { withQueueLease, acknowledge } = h.load('redis');
    await h.redis.rpush('fixture', 'retained');
    await assert.rejects(withQueueLease('test_lock', 120000, async (lease: any) => {
      h.redis.locks.set('test_lock', { value: 'new owner', until: Date.now() + 120000 });
      await acknowledge(lease, 'fixture', ['retained']);
    }), /QUEUE_LEASE_LOST/);
    assert.deepEqual(h.redis.list('fixture'), ['retained']); assert.equal(h.redis.value('test_lock'), 'new owner');
  });

  test('partial multi-chunk push failure is surfaced, retaining earlier successful chunks', async () => {
    const h = createHarness(); const { pushQueueItems } = h.load('redis');
    const push = h.redis.rpush.bind(h.redis); let count = 0;
    h.redis.rpush = async (key: string, ...values: string[]) => { if (++count === 2) throw new Error('Injected second chunk failure'); return push(key, ...values); };
    const values = Array.from({ length: 1000 }, (_, i) => String(i));
    await assert.rejects(pushQueueItems('fixture', values), /second chunk failure/);
    assert.deepEqual(h.redis.list('fixture'), values.slice(0, 500));
  });

  test('bounded pushes preserve order for small, 1000-record, and byte-limited batches', async () => {
    const h = createHarness(); const { pushQueueItems } = h.load('redis');
    for (const values of [['one'], Array.from({ length: 1000 }, (_, i) => String(i)), Array(30).fill('x'.repeat(400_000))]) {
      h.redis.lists.clear(); h.redis.resetCounts(); await pushQueueItems('fixture', values);
      assert.deepEqual(h.redis.list('fixture'), values); assert(h.redis.commands.RPUSH <= 2);
    }
    h.redis.lists.clear();
    h.redis.resetCounts();
    const oversized = 'x'.repeat(9 * 1024 * 1024);
    await pushQueueItems('fixture', ['valid', oversized, 'last']);
    assert.deepEqual(h.redis.list('fixture'), ['valid', oversized, 'last']);
    assert.equal(h.redis.commands.RPUSH, 3, 'indivisible large records must be sent alone');
  });

  test('1000 accepted events persist and embed once, with scoped queue completion', async () => {
    const result = await measureQueue();
    assert.equal(result.persisted, 1000); assert.equal(result.embedded, 1000); assert.equal(result.providerCalls, 10);
  });

  test('storage validation quarantines malformed records without blocking valid records', async () => {
    const h = createHarness();
    const base = JSON.parse(buffered(1));
    const invalid = ['not json', JSON.stringify({ ...base, service: 'x'.repeat(101) }), JSON.stringify({ ...base, timestamp: 'nonsense' }), JSON.stringify({ ...base, timestamp: '2026-02-30T00:00:00Z' }), JSON.stringify({ ...base, metadata: { bad: '\u0000' } }), JSON.stringify({ ...base, message: '\uD800' }), JSON.stringify({ ...base, message: 42 })];
    const { normalizeLog } = h.load('utils/logInput');
    assert.equal(normalizeLog({ message: 'café 🚀', service: '🚀'.repeat(100) }, PROJECT, base.ingestion_id).message, 'café 🚀');
    await h.redis.rpush('log_buffer', buffered(2), ...invalid, buffered(3, OTHER_PROJECT));
    await h.load('workers/flushWorker').flushLogs();
    assert.equal(h.rows.size, 2); assert.equal(h.redis.list('log_dead_letter').length, invalid.length);
    assert.equal(h.redis.list('log_processing').length, 0);
  });

  test('permanent SQL failures are isolated; transient failures stay recoverable', async () => {
    let unavailable = false;
    const h = createHarness({ beforeQuery: (sql, params) => {
      if (!sql.includes('INSERT INTO logs')) return;
      if (unavailable) throw Object.assign(new Error('offline'), { code: '08006' });
      if (params.includes('poison')) throw Object.assign(new Error('bad data'), { code: '22008' });
    } });
    const bad = JSON.stringify({ ...JSON.parse(buffered(2)), message: 'poison' });
    await h.redis.rpush('log_buffer', buffered(1), bad, buffered(3));
    await h.load('workers/flushWorker').flushLogs();
    assert.equal(h.rows.size, 2); assert.equal(h.redis.list('log_dead_letter').length, 1);
    unavailable = true; await h.redis.rpush('log_buffer', buffered(4));
    await h.load('workers/flushWorker').flushLogs();
    assert.equal(h.redis.list('log_processing').length, 1);
    unavailable = false; await h.load('workers/flushWorker').flushLogs();
    assert.equal(h.rows.size, 3); assert.equal(h.redis.list('log_processing').length, 0);
  });

  test('post-commit queue failure recovers idempotently, preserving processing order', async () => {
    const h = createHarness();
    await h.redis.rpush('log_buffer', buffered(1), buffered(2)); h.redis.failPush = true;
    await h.load('workers/flushWorker').flushLogs();
    assert.equal(h.rows.size, 2); assert.equal(h.redis.list('log_processing').length, 2);
    h.redis.failPush = false;
    // A new harness with the same durable state represents a restarted process.
    const restarted = createHarness(); restarted.redis.lists = h.redis.lists; restarted.rows.clear();
    for (const [key, row] of h.rows) restarted.rows.set(key, row);
    await restarted.redis.rpush('log_buffer', buffered(3));
    await restarted.load('workers/flushWorker').flushLogs();
    assert.equal(restarted.rows.size, 3); assert.equal(restarted.redis.list('log_processing').length, 0);
    assert.deepEqual(restarted.redis.list('embedding_queue').map(raw => JSON.parse(raw).log_id), ['1', '2', '3']);
  });

  test('embedding provider/DB failures retain jobs and skip already persisted vectors after restart', async () => {
    let failUpdate = false;
    const h = createHarness({ beforeQuery: sql => { if (failUpdate && sql.includes('UPDATE logs')) throw new Error('DB unavailable'); } });
    await h.redis.rpush('log_buffer', buffered(1)); await h.load('workers/flushWorker').flushLogs();
    const embed = h.load('workers/embeddingWorker').processEmbeddings;
    h.provider.fail = true; await embed(); assert.equal(h.redis.list('embedding_queue').length, 1);
    h.provider.fail = false; failUpdate = true; await embed(); assert.equal(h.redis.list('embedding_queue').length, 1);
    failUpdate = false; await embed(); assert.equal(h.redis.list('embedding_queue').length, 0);
    const row = [...h.rows.values()][0]; const original = row.embedding;
    const job = JSON.stringify({ log_id: row.id, project_id: PROJECT, message: 'stale' });
    await h.redis.rpush('embedding_queue', job, job);
    const calls = h.provider.calls; await embed();
    assert.equal(h.provider.calls, calls); assert.equal(row.embedding, original); assert.equal(h.redis.list('embedding_queue').length, 0);
  });

  test('lease loss during provider work prevents update/ack; restart completes retained jobs', async () => {
    const h = createHarness(); await h.redis.rpush('log_buffer', buffered(1)); await h.load('workers/flushWorker').flushLogs();
    h.provider.wait = async () => { h.redis.locks.set('log_embedding_worker_lock', { value: 'another worker', until: Date.now() + 120000 }); };
    await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal([...h.rows.values()][0].embedding, null); assert.equal(h.redis.list('embedding_queue').length, 1);
    h.redis.locks.clear(); h.provider.wait = undefined;
    await h.load('workers/embeddingWorker').processEmbeddings(); assert.equal(h.redis.list('embedding_queue').length, 0);
  });

  test('malformed/missing/wrong-project embedding jobs are accounted for, never embedded', async () => {
    const h = createHarness(); await h.redis.rpush('log_buffer', buffered(1)); await h.load('workers/flushWorker').flushLogs();
    await h.redis.rpush('embedding_queue', 'invalid', JSON.stringify({ log_id: '1', project_id: OTHER_PROJECT }), JSON.stringify({ log_id: '999', project_id: PROJECT }));
    await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal(h.provider.calls, 1); assert.equal(h.redis.list('log_dead_letter').length, 3); assert.equal(h.redis.list('embedding_queue').length, 0);
  });

  test('overlapping executions share in-flight work and stop waits for completion', async () => {
    const h = createHarness(); await h.redis.rpush('log_buffer', buffered(1)); await h.load('workers/flushWorker').flushLogs();
    let release!: () => void;
    h.provider.wait = () => new Promise<void>(resolve => { release = resolve; });
    const worker = h.load('workers/embeddingWorker'); const stop = worker.startEmbeddingWorker();
    const first = worker.processEmbeddings(); assert.equal(first, worker.processEmbeddings());
    while (!release) await new Promise(resolve => setImmediate(resolve));
    let drained = false; const stopping = stop().then(() => { drained = true; });
    await new Promise(resolve => setImmediate(resolve)); assert.equal(drained, false);
    release(); await stopping; assert.equal(h.provider.calls, 1); assert.equal(h.redis.list('embedding_queue').length, 0);
  });

  test('flush persists scoped records and embeds a complete batch', async () => {
    const h = createHarness();
    await h.redis.rpush('log_buffer', buffered(1), buffered(2, OTHER_PROJECT));
    await h.load('workers/flushWorker').flushLogs();
    assert.equal(h.rows.size, 2);
    assert.equal(h.redis.list('log_processing').length, 0);
    await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal([...h.rows.values()].filter(row => row.embedding).length, 2);
    assert.equal(h.redis.list('embedding_queue').length, 0);
  });
}
