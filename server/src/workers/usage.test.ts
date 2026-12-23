import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import axios from 'axios';
import { createClient } from 'redis';
import { buffered, createHarness, localSqlFixture, ManualClock, PROJECT, OTHER_PROJECT } from './pipeline.test';

const settle = () => new Promise(resolve => setImmediate(resolve));

test('idle workers back off, local embedding wake is immediate, and repeated starts share schedules', async () => {
  const clock = new ManualClock();
  const h = createHarness({ runtime: clock.runtime });
  const flush = h.load('workers/flushWorker'); const embed = h.load('workers/embeddingWorker');
  const stopFlush = flush.startFlushWorker(); const stopEmbed = embed.startEmbeddingWorker();
  assert.equal(flush.startFlushWorker(), stopFlush); assert.equal(embed.startEmbeddingWorker(), stopEmbed);
  await clock.advance(600_000); h.redis.resetCounts();
  await clock.advance(60_000);
  assert.equal(h.redis.total, 4); assert.equal(h.redis.commands.SET, undefined);
  assert.equal(h.statements.length, 0);
  const start = clock.now;
  let completedAt = 0;
  h.provider.wait = async () => { completedAt = clock.now; };
  await h.redis.rpush('log_buffer', buffered(1));
  await clock.advance(30_000);
  assert.equal(h.rows.size, 1); assert([...h.rows.values()][0].embedding);
  assert(completedAt - start <= 30_000);
  assert.equal(h.redis.list('log_processing').length, 0); assert.equal(h.redis.list('embedding_queue').length, 0);
  await Promise.all([stopFlush(), stopEmbed()]);
  const calls = h.redis.total; await clock.advance(60_000); assert.equal(h.redis.total, calls);
  assert.equal(clock.timers.size, 0);
});

test('polling resets its active interval, never overlaps and drains in-flight work on stop', async () => {
  const clock = new ManualClock(); const h = createHarness({ runtime: clock.runtime });
  const { startQueuePolling } = h.load('workers/queuePolling');
  let work = false; let release: (() => void) | undefined; const times: number[] = [];
  const polling = startQueuePolling(async () => {
    times.push(clock.now);
    if (work) await new Promise<void>(resolve => { release = resolve; });
    return work;
  }, 2000, () => clock.now);
  await clock.advance(600_000);
  work = true; polling.wake(); await clock.advance(0);
  const first = times.length;
  polling.wake(); await clock.advance(30_000); assert.equal(times.length, first);
  release!(); await settle(); await clock.advance(0);
  assert.equal(times.length, first + 1);
  let drained = false; const stopping = polling.stop().then(() => { drained = true; });
  await settle(); assert.equal(drained, false);
  work = false; release!(); await stopping;
  assert.equal(clock.timers.size, 0);
  const activeClock = new ManualClock();
  const activeTimes: number[] = [];
  const active = createHarness({ runtime: activeClock.runtime }).load('workers/queuePolling').startQueuePolling(async () => {
    activeTimes.push(activeClock.now); return true;
  }, 2000, () => activeClock.now);
  await activeClock.advance(6000); assert.deepEqual(activeTimes, [0, 2000, 4000, 6000]); await active.stop();
  const slowClock = new ManualClock(); let count = 0; let finish!: () => void;
  const slow = createHarness({ runtime: slowClock.runtime }).load('workers/queuePolling').startQueuePolling(async () => {
    if (++count === 1) await new Promise<void>(resolve => { finish = resolve; });
    return true;
  }, 10000, () => slowClock.now);
  await slowClock.advance(9000); finish(); await settle();
  await slowClock.advance(999); assert.equal(count, 1);
  await slowClock.advance(1); assert.equal(count, 2, 'slow processing must not add a second full interval'); await slow.stop();
});

test('failed anomaly-marker acknowledgement retains jobs; restart skips persisted embeddings and marks pending work', async () => {
  const h = createHarness(); await h.redis.rpush('log_buffer', buffered(1));
  await h.load('workers/flushWorker').flushLogs();
  const queued = JSON.parse(h.redis.list('embedding_queue')[0]);
  queued.anomaly_since = Date.now() - 7_200_000;
  h.redis.lists.set('embedding_queue', [JSON.stringify(queued)]);
  const evalCommand = h.redis.eval.bind(h.redis);
  h.redis.eval = async (script, keys, args) => {
    if (script.includes('logdrain:ack-embeddings')) throw new Error('Redis connection interrupted before acknowledgement');
    return evalCommand(script, keys, args);
  };
  await h.load('workers/embeddingWorker').processEmbeddings();
  assert.equal(h.redis.list('embedding_queue').length, 1); assert.equal(h.provider.calls, 1);
  const restarted = createHarness(); restarted.redis.lists = h.redis.lists;
  for (const [key, row] of h.rows) restarted.rows.set(key, row);
  await restarted.load('workers/embeddingWorker').processEmbeddings();
  assert.equal(restarted.provider.calls, 0); assert.equal(restarted.redis.list('embedding_queue').length, 0);
  const marker = await restarted.redis.get(restarted.load('redis').ANOMALY_PENDING);
  assert(marker); assert.equal(JSON.parse(marker).since, queued.anomaly_since);
});

function anomalyFixture() {
  const state = { mlDown: false, dbDown: false, alertDown: false, queries: 0, posts: 0, wait: undefined as undefined | (() => Promise<void>) };
  const alerts: Array<{ rule: string; project: string; details: any }> = [];
  const scopes: string[] = [];
  const modules = {
    axios: {
      get: async () => { if (state.mlDown) throw new Error('ML HTTP 503'); return {}; },
      post: async (_url: string, body: any) => {
        state.posts++; if (state.wait) await state.wait();
        return { data: { results: [{ log_id: body.log_ids[0], anomaly_score: 0.9, is_anomaly: true }], anomalies_found: 1 } };
      },
    },
    'routes/alerts.ts': { fireAlert: async (rule: string, project: string, details: any) => {
      if (state.alertDown) throw new Error('Alert INSERT connection failure'); alerts.push({ rule, project, details });
    } },
  };
  const query = async (sql: string, params: any[] = []) => {
    state.queries++;
    if (state.dbDown) throw new Error('PostgreSQL connection interrupted');
    if (sql.includes('SELECT DISTINCT')) return [PROJECT, OTHER_PROJECT].map(project_id => ({ project_id, service: 'shared-service' }));
    if (sql.includes('SELECT id, embedding')) {
      scopes.push(params[0]);
      return Array.from({ length: 10 }, (_, i) => ({ id: (params[0] === PROJECT ? 1 : 101) + i, embedding: Array(1536).fill(0.01) }));
    }
    if (sql.includes('UPDATE logs')) { assert(sql.includes('project_id = $3')); assert([PROJECT, OTHER_PROJECT].includes(params[2])); return []; }
    if (sql.includes('FROM alert_rules')) return [{ id: 'rule-' + params[0] }];
    throw new Error('Unexpected fixture SQL');
  };
  return { h: createHarness({ query, modules }), state, alerts, scopes, query, modules };
}

test('anomaly startup recovery runs once; new durable embedding markers trigger scoped runs without idle SQL', async () => {
  const { h, state, alerts, scopes } = anomalyFixture();
  const worker = h.load('workers/anomalyWorker');
  await worker.detectAnomalies();
  assert.equal(alerts.length, 2); assert.deepEqual(scopes, [PROJECT, OTHER_PROJECT]);
  const queries = state.queries;
  for (let i = 0; i < 6; i++) await worker.detectAnomalies();
  assert.equal(state.queries, queries);
  const { withQueueLease, acknowledge, ANOMALY_PENDING } = h.load('redis');
  await h.redis.rpush('embedding_queue', 'completed-job');
  await withQueueLease('embedding-test', 120000, async (lease: any) => {
    await acknowledge(lease, 'embedding_queue', ['completed-job'], Date.now() - 7_200_000);
  });
  assert.equal(h.redis.list('embedding_queue').length, 0); assert(await h.redis.get(ANOMALY_PENDING));
  await worker.detectAnomalies(); assert.equal(alerts.length, 4); assert.equal(await h.redis.get(ANOMALY_PENDING), null);
  for (const alert of alerts) { assert.equal(alert.rule, 'rule-' + alert.project); assert.equal(alert.details.service, 'shared-service'); }
});

test('anomaly ML, database and alert failures preserve the durable window across restart and retry', async () => {
  const fixture = anomalyFixture(); const { h, state } = fixture;
  const worker = h.load('workers/anomalyWorker'); const { ANOMALY_PENDING } = h.load('redis');
  state.mlDown = true; await worker.detectAnomalies(); assert.equal(state.queries, 0);
  const pending = await h.redis.get(ANOMALY_PENDING); assert(pending);
  state.mlDown = false; state.dbDown = true; await worker.detectAnomalies(); assert.equal(await h.redis.get(ANOMALY_PENDING), pending);
  state.dbDown = false; state.alertDown = true; await worker.detectAnomalies(); assert.equal(await h.redis.get(ANOMALY_PENDING), pending);
  state.alertDown = false;
  const restarted = createHarness({ query: fixture.query, modules: fixture.modules }); restarted.redis.strings = h.redis.strings;
  await restarted.load('workers/anomalyWorker').detectAnomalies();
  assert.equal(await h.redis.get(ANOMALY_PENDING), null);
  assert(restarted.statements.filter(sql => sql.includes('timestamp >=')).length > 0);
  assert.equal(fixture.alerts.length, 2);
});

test('anomaly runs do not overlap and concurrent embedding notifications survive completion', async () => {
  const { h, state } = anomalyFixture();
  const worker = h.load('workers/anomalyWorker'); const redisModule = h.load('redis');
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; }); state.wait = () => wait;
  const first = worker.detectAnomalies(); assert.equal(worker.detectAnomalies(), first);
  while (!state.posts) await settle();
  const other = anomalyFixture();
  other.h.redis.locks = h.redis.locks; other.h.redis.strings = h.redis.strings;
  await other.h.load('workers/anomalyWorker').detectAnomalies();
  assert.equal(other.state.queries, 0, 'a second worker cannot scan while the lease is owned');
  await redisModule.markAnomaliesPending();
  const latest = await h.redis.get(redisModule.ANOMALY_PENDING);
  release(); await first; assert.equal(await h.redis.get(redisModule.ANOMALY_PENDING), latest);
  state.wait = undefined; await worker.detectAnomalies(); assert.equal(await h.redis.get(redisModule.ANOMALY_PENDING), null);
});

test('anomaly marker is rechecked after lease acquisition so stale hints cannot repeat completed work', async () => {
  const { h, state } = anomalyFixture();
  const get = h.redis.get.bind(h.redis); let first = true;
  h.redis.get = async key => {
    const pending = await get(key);
    if (first && key === 'log_anomaly_pending') { first = false; h.redis.strings.delete(key); }
    return pending;
  };
  await h.load('workers/anomalyWorker').detectAnomalies();
  assert.equal(state.queries, 0);
});

test('API-key authentication is always performed; usage writes are throttled, coalesced and independent per key', async () => {
  let now = 0; let comparisons = 0; let selects = 0; let writes = 0; let revoked = false;
  let failWrite = false; let hold: Promise<void> | undefined;
  const used = new Map<string, number>();
  const h = createHarness({ modules: { bcrypt: { compare: async (raw: string, hash: string) => { comparisons++; return raw === hash; } } },
    query: async (sql, params = []) => {
      const id = params[0] as string;
      if (sql.includes('SELECT')) {
        selects++; if (revoked) return [];
        return [{ id, project_id: id === 'key-a' ? PROJECT : OTHER_PROJECT, key_hash: id, usage_due: !used.has(id) || now - used.get(id)! > 300000 }];
      }
      assert(sql.includes("last_used < NOW() - INTERVAL '5 minutes'")); writes++;
      if (hold) await hold;
      if (failWrite) throw new Error('PostgreSQL usage UPDATE failed');
      if (!used.has(id) || now - used.get(id)! > 300000) used.set(id, now);
      return [];
    } });
  const auth = h.load('middleware/apiKey').apiKeyAuth;
  const request = async (key = 'key-a') => {
    const req: any = { headers: { authorization: 'Bearer ' + key } }; let status = 200; let passed = false;
    await auth(req, { status: (code: number) => { status = code; return { json() {} }; } }, () => { passed = true; });
    return { req, status, passed };
  };
  let release!: () => void; hold = new Promise<void>(resolve => { release = resolve; });
  const requests = await Promise.all(Array.from({ length: 20 }, () => request()));
  assert.equal(selects, 20); assert.equal(comparisons, 20); assert.equal(writes, 1); assert(requests.every(r => r.passed && r.req.project_id === PROJECT));
  release(); hold = undefined; await settle();
  await request(); assert.equal(writes, 1);
  assert.equal((await request('key-b')).req.project_id, OTHER_PROJECT); await settle(); assert.equal(writes, 2);
  now = 300001; await request(); await settle(); assert.equal(writes, 3);
  now += 300001; failWrite = true; assert((await request()).passed); await settle();
  failWrite = false; await request(); await settle(); assert.equal(writes, 5, 'failed usage writes must be retryable');
  revoked = true; const rejected = await request(); assert.equal(rejected.status, 401); assert.equal(rejected.passed, false);
});

// Explicit opt-in: dedicated loopback Redis (56389) and PostgreSQL (55489).
// No .env, production URL, migration, existing database or model credentials.
if (process.argv.includes('--local-integration')) test('real Redis Lua, lease expiry, pgvector persistence and anomaly HTTP recovery', async () => {
  const sql = await localSqlFixture(0, true);
  const redis = createClient({ url: 'redis://127.0.0.1:56389' });
  await redis.connect();
  let healthy = false;
  const ml = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (!healthy) { res.writeHead(503).end('{}'); return; }
    if (req.url === '/health') { res.end('{}'); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert(body.embeddings.every((vector: number[]) => vector.length === 1536));
    res.end(JSON.stringify({ results: [{ log_id: body.log_ids[0], anomaly_score: 0.9, is_anomaly: true }], anomalies_found: 1 }));
  });
  await new Promise<void>(resolve => ml.listen(0, '127.0.0.1', resolve));
  const address = ml.address() as { port: number };
  const mlUrl = `http://127.0.0.1:${address.port}`;
  const h = createHarness({ query: sql.query, modules: { axios: {
    get: () => axios.get(mlUrl + '/health'),
    post: (_url: string, body: unknown) => axios.post(mlUrl + '/detect-anomalies', body),
  } } });
  const queue = h.load('redis');
  queue.redis = {
    exists: (...keys: string[]) => redis.exists(keys), get: (key: string) => redis.get(key),
    rpush: (key: string, ...values: string[]) => redis.rPush(key, values),
    set: (key: string, value: string, options: { px: number }) => redis.set(key, value, { PX: options.px, NX: true }),
    eval: (script: string, keys: string[], args: Array<string | number>) => redis.eval(script, { keys, arguments: args.map(String) }),
  };
  try {
    // TEMP tables are session-local; release the fixture transaction before the
    // real worker exercises its own BEGIN/COMMIT boundaries on that session.
    await sql.pool.query('COMMIT');
    for (const project of [PROJECT, OTHER_PROJECT]) await sql.query(
      `INSERT INTO alert_rules(project_id,name,condition,service) VALUES($1,'fixture','{"type":"anomaly"}','fixture')`, [project]);
    const logs = Array.from({ length: 20 }, (_, i) => JSON.stringify({
      ...JSON.parse(buffered(i + 1, i < 10 ? PROJECT : OTHER_PROJECT)), timestamp: new Date().toISOString(),
    }));
    await queue.pushQueueItems('log_buffer', logs);
    await h.load('workers/flushWorker').flushLogs();
    await redis.set('log_embedding_worker_lock', 'interrupted-worker', { PX: 150 });
    await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal(await redis.lLen('embedding_queue'), 20);
    await new Promise(resolve => setTimeout(resolve, 200));
    await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal(await redis.lLen('embedding_queue'), 0);
    assert(await redis.get(queue.ANOMALY_PENDING));
    const dimensions = await sql.query('SELECT vector_dims(embedding) AS dimensions, COUNT(*)::int AS count FROM logs GROUP BY vector_dims(embedding)');
    assert.deepEqual(dimensions, [{ dimensions: 1536, count: 20 }]);
    const anomalies = h.load('workers/anomalyWorker');
    const before = h.statements.length;
    await anomalies.detectAnomalies(); assert.equal(h.statements.length, before, 'HTTP 503 skips SQL and retains work');
    assert(await redis.get(queue.ANOMALY_PENDING));
    healthy = true; await anomalies.detectAnomalies();
    assert.equal(await redis.get(queue.ANOMALY_PENDING), null);
    const events = await sql.query('SELECT project_id, COUNT(*)::int AS count FROM alert_events GROUP BY project_id ORDER BY project_id');
    assert.deepEqual(events, [{ project_id: PROJECT, count: 1 }, { project_id: OTHER_PROJECT, count: 1 }]);
    const idle = h.statements.length; await anomalies.detectAnomalies(); assert.equal(h.statements.length, idle);
    const stored = await sql.query('SELECT COUNT(*)::int AS count, COUNT(DISTINCT ingestion_id)::int AS unique_count FROM logs');
    assert.deepEqual(stored, [{ count: 20, unique_count: 20 }]);
    console.log('LOCAL INTEGRATION: 20 unique logs, vector(1536), expired lease recovery, durable marker, HTTP 503 retry, 2 scoped alerts, zero idle anomaly SQL');
  } finally {
    await redis.quit(); await sql.close();
    await new Promise<void>(resolve => { ml.closeAllConnections(); ml.close(() => resolve()); });
  }
});
