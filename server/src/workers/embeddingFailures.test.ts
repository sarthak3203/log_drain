import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import OpenAI from 'openai';
import { buffered, createHarness, OTHER_PROJECT } from './pipeline.test';

// Exercise real HTTP failures and the installed SDK's error objects. All
// database/queue state is isolated in the existing in-memory worker harness.
async function fixture(reject: (messages: string[]) => number | 'disconnect' | undefined) {
  const successful = new Map<string, number>();
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { input } = JSON.parse(body) as { input: string[] };
    const status = reject(input);
    if (status === 'disconnect') { req.socket.destroy(); return; }
    res.setHeader('content-type', 'application/json');
    if (status) {
      res.writeHead(status).end(JSON.stringify({ error: { message: 'Controlled provider rejection' } }));
      return;
    }
    for (const message of input) successful.set(message, (successful.get(message) || 0) + 1);
    res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: Array(1536).fill(0.01) })) }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const client = new OpenAI({ apiKey: 'local-fixture', baseURL: `http://127.0.0.1:${address.port}/v1`, maxRetries: 0 });
  return {
    successful,
    modules: { 'services/embedding.ts': { getBatchEmbeddings: async (messages: string[]) => {
      const response = await client.embeddings.create({ model: 'text-embedding-3-small', input: messages, encoding_format: 'float' });
      return response.data.map(item => item.embedding);
    } } },
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test('HTTP 400 poison job and duplicate jobs do not block later batches or other projects', async () => {
  const provider = await fixture(messages => messages.includes('Fixture event 1') ? 400 : undefined);
  try {
    const h = createHarness({ modules: provider.modules });
    await h.redis.rpush('log_buffer', ...Array.from({ length: 201 }, (_, i) => buffered(i + 1, i % 2 ? OTHER_PROJECT : undefined)));
    await h.load('workers/flushWorker').flushLogs();
    const [bad, valid] = h.redis.list('embedding_queue');
    await h.redis.rpush('embedding_queue', bad, valid);
    for (let i = 0; i < 3; i++) await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal(h.rows.size, 201);
    assert.equal([...h.rows.values()].filter(row => row.embedding).length, 200);
    assert.equal(h.redis.list('embedding_queue').length, 0);
    assert.equal(h.redis.list('log_dead_letter').length, 2);
    assert(h.redis.list('log_dead_letter').every(raw => JSON.parse(raw).raw === bad));
    assert.equal(provider.successful.size, 200);
    assert([...provider.successful.values()].every(count => count === 1));
  } finally { await provider.close(); }
});

test('HTTP 413 and 422 are isolated to rejected jobs', async t => {
  for (const status of [413, 422]) await t.test(String(status), async () => {
    const provider = await fixture(messages => messages.includes('Fixture event 1') ? status : undefined);
    try {
      const h = createHarness({ modules: provider.modules });
      await h.redis.rpush('log_buffer', buffered(1), buffered(2));
      await h.load('workers/flushWorker').flushLogs();
      await h.load('workers/embeddingWorker').processEmbeddings();
      assert.equal([...h.rows.values()].filter(row => row.embedding).length, 1);
      assert.equal(h.redis.list('embedding_queue').length, 0);
      assert.equal(h.redis.list('log_dead_letter').length, 1);
    } finally { await provider.close(); }
  });
});

test('transient, connection and authentication/configuration failures remain retryable', async t => {
  for (const status of [401, 403, 404, 408, 409, 429, 500, 503, 504, 'disconnect'] as const) await t.test(String(status), async () => {
    let recovered = false;
    const provider = await fixture(() => recovered ? undefined : status);
    try {
      const h = createHarness({ modules: provider.modules });
      await h.redis.rpush('log_buffer', buffered(1), buffered(2));
      await h.load('workers/flushWorker').flushLogs();
      await h.load('workers/embeddingWorker').processEmbeddings();
      assert.equal(h.redis.list('embedding_queue').length, 2);
      assert.equal(h.redis.list('log_dead_letter').length, 0);
      assert.equal([...h.rows.values()].filter(row => row.embedding).length, 0);
      recovered = true;
      await h.load('workers/embeddingWorker').processEmbeddings();
      assert.equal(h.redis.list('embedding_queue').length, 0);
      assert.equal([...h.rows.values()].filter(row => row.embedding).length, 2);
    } finally { await provider.close(); }
  });
});

test('partial success followed by a transient failure skips persisted vectors on retry', async () => {
  let recovered = false;
  const provider = await fixture(messages => messages.includes('Fixture event 2') ? 400
    : !recovered && messages.includes('Fixture event 3') ? 503 : undefined);
  try {
    const h = createHarness({ modules: provider.modules });
    await h.redis.rpush('log_buffer', ...[1, 2, 3, 4].map(i => buffered(i)));
    await h.load('workers/flushWorker').flushLogs();
    await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal([...h.rows.values()].filter(row => row.embedding).length, 1);
    assert.equal(h.redis.list('log_dead_letter').length, 1);
    assert.equal(h.redis.list('embedding_queue').length, 3);
    recovered = true;
    await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal([...h.rows.values()].filter(row => row.embedding).length, 3);
    assert.equal(h.redis.list('embedding_queue').length, 0);
    assert([...provider.successful.values()].every(count => count === 1));
  } finally { await provider.close(); }
});

test('lease loss during a permanent rejection prevents quarantine, updates and acknowledgement', async () => {
  let loseLease: (() => void) | undefined;
  const provider = await fixture(messages => {
    loseLease?.();
    return messages.includes('Fixture event 1') ? 400 : undefined;
  });
  try {
    const h = createHarness({ modules: provider.modules });
    await h.redis.rpush('log_buffer', buffered(1), buffered(2));
    await h.load('workers/flushWorker').flushLogs();
    loseLease = () => h.redis.locks.set('log_embedding_worker_lock', { value: 'replacement', until: Date.now() + 120000 });
    await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal(h.redis.list('embedding_queue').length, 2);
    assert.equal(h.redis.list('log_dead_letter').length, 0);
    assert.equal([...h.rows.values()].filter(row => row.embedding).length, 0);
    assert.equal(h.redis.value('log_embedding_worker_lock'), 'replacement');
    loseLease = undefined; h.redis.locks.clear();
    await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal(h.redis.list('embedding_queue').length, 0);
    assert.equal(h.redis.list('log_dead_letter').length, 1);
    assert.equal([...h.rows.values()].filter(row => row.embedding).length, 1);
  } finally { await provider.close(); }
});

test('failed dead-letter transfer retains the permanently rejected job for recovery', async () => {
  const provider = await fixture(() => 400);
  try {
    const h = createHarness({ modules: provider.modules });
    await h.redis.rpush('log_buffer', buffered(1));
    await h.load('workers/flushWorker').flushLogs();
    h.redis.failPush = true;
    await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal(h.redis.list('embedding_queue').length, 1);
    assert.equal(h.redis.list('log_dead_letter').length, 0);
    h.redis.failPush = false;
    await h.load('workers/embeddingWorker').processEmbeddings();
    assert.equal(h.redis.list('embedding_queue').length, 0);
    assert.equal(h.redis.list('log_dead_letter').length, 1);
  } finally { await provider.close(); }
});
