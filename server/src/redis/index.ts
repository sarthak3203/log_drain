import 'dotenv/config';
import { Redis as UpstashRedis } from '@upstash/redis';
import { createClient } from 'redis';
import { randomUUID } from 'node:crypto';

type ListSide = 'left' | 'right';

interface RedisPipeline {
  rpush(key: string, ...values: string[]): RedisPipeline;
  lmove(source: string, destination: string, from: ListSide, to: ListSide): RedisPipeline;
  lrem(key: string, count: number, value: string): RedisPipeline;
  exec(): Promise<unknown[]>;
}

interface RedisClient {
  get(key: string): Promise<string | null>;
  exists(...keys: string[]): Promise<number>;
  close(): Promise<void>;
  rpush(key: string, ...values: string[]): Promise<number>;
  lpop(key: string, count: number): Promise<string[] | null>;
  lmove(source: string, destination: string, from: ListSide, to: ListSide): Promise<string | null>;
  lrem(key: string, count: number, value: string): Promise<number>;
  set(key: string, value: string, options: { px: number; nx: true }): Promise<string | null>;
  eval(script: string, keys: string[], args: Array<string | number>): Promise<unknown>;
  pipeline(): RedisPipeline;
}

class UpstashPipeline implements RedisPipeline {
  private readonly pipeline;

  constructor(redis: UpstashRedis) {
    this.pipeline = redis.pipeline();
  }

  rpush(key: string, ...values: string[]): this {
    this.pipeline.rpush(key, ...values);
    return this;
  }

  lmove(source: string, destination: string, from: ListSide, to: ListSide): this {
    this.pipeline.lmove(source, destination, from, to);
    return this;
  }

  lrem(key: string, count: number, value: string): this {
    this.pipeline.lrem(key, count, value);
    return this;
  }

  async exec(): Promise<unknown[]> {
    return this.pipeline.exec();
  }
}

class LocalPipeline implements RedisPipeline {
  private readonly commands: Array<() => Promise<unknown>> = [];

  constructor(private readonly client: LocalRedisClient) {}

  rpush(key: string, ...values: string[]): this {
    this.commands.push(() => this.client.rpush(key, ...values));
    return this;
  }

  lmove(source: string, destination: string, from: ListSide, to: ListSide): this {
    this.commands.push(() => this.client.lmove(source, destination, from, to));
    return this;
  }

  lrem(key: string, count: number, value: string): this {
    this.commands.push(() => this.client.lrem(key, count, value));
    return this;
  }

  async exec(): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const command of this.commands) results.push(await command());
    return results;
  }
}

class UpstashRedisClient implements RedisClient {
  private readonly client = UpstashRedis.fromEnv({ automaticDeserialization: false });

  exists(...keys: string[]): Promise<number> { return this.client.exists(...keys); }
  get(key: string): Promise<string | null> { return this.client.get<string>(key); }
  async close(): Promise<void> {} // REST has no persistent connection.

  rpush(key: string, ...values: string[]): Promise<number> {
    return this.client.rpush(key, ...values);
  }

  lpop(key: string, count: number): Promise<string[] | null> {
    return this.client.lpop<string[]>(key, count);
  }

  lmove(source: string, destination: string, from: ListSide, to: ListSide): Promise<string | null> {
    return this.client.lmove<string>(source, destination, from, to) as Promise<string | null>;
  }

  lrem(key: string, count: number, value: string): Promise<number> {
    return this.client.lrem(key, count, value);
  }

  set(key: string, value: string, options: { px: number; nx: true }): Promise<string | null> {
    return this.client.set(key, value, options);
  }

  eval(script: string, keys: string[], args: Array<string | number>): Promise<unknown> {
    return this.client.eval(script, keys, args);
  }

  pipeline(): RedisPipeline {
    return new UpstashPipeline(this.client);
  }
}

class LocalRedisClient implements RedisClient {
  private readonly client = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' });
  private connecting: Promise<unknown> | undefined;

  constructor() {
    this.client.on('error', (error) => {
      console.error('Local Redis client error:', error);
    });
  }

  async exists(...keys: string[]): Promise<number> {
    return this.command(['EXISTS', ...keys]) as Promise<number>;
  }
  async get(key: string): Promise<string | null> { return this.command(['GET', key]) as Promise<string | null>; }

  async close(): Promise<void> {
    if (this.connecting) await this.connecting;
    if (this.client.isOpen) await this.client.quit();
  }

  private async command(args: string[]): Promise<unknown> {
    if (!this.client.isOpen) {
      this.connecting ||= this.client.connect().finally(() => {
        this.connecting = undefined;
      });
      await this.connecting;
    }
    return this.client.sendCommand(args);
  }

  async rpush(key: string, ...values: string[]): Promise<number> {
    return this.command(['RPUSH', key, ...values]) as Promise<number>;
  }

  async lpop(key: string, count: number): Promise<string[] | null> {
    return this.command(['LPOP', key, String(count)]) as Promise<string[] | null>;
  }

  async lmove(source: string, destination: string, from: ListSide, to: ListSide): Promise<string | null> {
    return this.command(['LMOVE', source, destination, from.toUpperCase(), to.toUpperCase()]) as Promise<string | null>;
  }

  async lrem(key: string, count: number, value: string): Promise<number> {
    return this.command(['LREM', key, String(count), value]) as Promise<number>;
  }

  async set(key: string, value: string, options: { px: number; nx: true }): Promise<string | null> {
    return this.command(['SET', key, value, 'PX', String(options.px), 'NX']) as Promise<string | null>;
  }

  async eval(script: string, keys: string[], args: Array<string | number>): Promise<unknown> {
    return this.command([
      'EVAL',
      script,
      String(keys.length),
      ...keys,
      ...args.map(String),
    ]);
  }

  pipeline(): RedisPipeline {
    return new LocalPipeline(this);
  }
}

const hasUpstashUrl = Boolean(process.env.UPSTASH_REDIS_REST_URL);
const hasUpstashToken = Boolean(process.env.UPSTASH_REDIS_REST_TOKEN);

if (hasUpstashUrl !== hasUpstashToken) {
  throw new Error('UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set together');
}

// Production uses Upstash REST. Local development keeps using the existing
// Docker Redis endpoint when the Upstash credentials are absent.
export const redis: RedisClient = hasUpstashUrl ? new UpstashRedisClient() : new LocalRedisClient();

// Bound argument count and target encoded REST size. An indivisible larger
// record is sent alone, preserving existing single-record behavior. Transport
// errors still propagate; successfully written earlier chunks aren't rolled back.
export function queueChunks(values: string[]): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let bytes = 1024;
  for (const value of values) {
    const size = Buffer.byteLength(JSON.stringify(value)) + 1;
    if (chunk.length && (chunk.length >= 500 || bytes + size > 8 * 1024 * 1024)) {
      chunks.push(chunk); chunk = []; bytes = 1024;
    }
    chunk.push(value); bytes += size;
  }
  if (chunk.length) chunks.push(chunk);
  return chunks;
}

const queueListeners = new Map<string, () => void>();
export function onQueuePush(key: string, wake: () => void): () => void {
  queueListeners.set(key, wake);
  return () => { if (queueListeners.get(key) === wake) queueListeners.delete(key); };
}

export async function pushQueueItems(key: string, values: string[]): Promise<void> {
  for (const chunk of queueChunks(values)) await redis.rpush(key, ...chunk);
  if (values.length) queueListeners.get(key)?.();
}

const OWNED = `if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return redis.error_reply('QUEUE_LEASE_LOST') end\n`;
const RENEW = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end return 0`;
const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1]) end return 0`;

export interface QueueLease {
  assertOwned(): Promise<void>;
  run(script: string, keys: string[], args: Array<string | number>): Promise<unknown>;
}

export async function withQueueLease(key: string, ttl: number, work: (lease: QueueLease) => Promise<void>): Promise<void> {
  const token = randomUUID();
  if (await redis.set(key, token, { px: ttl, nx: true }) !== 'OK') return;
  let lost = false;
  const renew = async () => {
    if (lost) throw new Error('QUEUE_LEASE_LOST');
    try {
      if (await redis.eval(RENEW, [key], [token, ttl]) !== 1) throw new Error('QUEUE_LEASE_LOST');
    } catch (error) { lost = true; throw error; }
  };
  const heartbeat = setInterval(() => { void renew().catch(() => { lost = true; }); }, Math.floor(ttl / 3));
  try {
    await work({
      assertOwned: renew,
      run: async (script, keys, args) => {
        if (lost) throw new Error('QUEUE_LEASE_LOST');
        return redis.eval(OWNED + script, [key, ...keys], [token, ...args]);
      },
    });
  } finally {
    clearInterval(heartbeat);
    await redis.eval(RELEASE, [key], [token]).catch(() => console.error('Unable to release queue lease; it will expire'));
  }
}

export const MOVE_QUEUE = `-- logdrain:move
  local result = {}
  local bytes = 1024
  for i = 1, tonumber(ARGV[4]) do
    local item = redis.call('LMOVE', KEYS[2], KEYS[3], string.upper(ARGV[2]), string.upper(ARGV[3]))
    if not item then break end
    if ARGV[5] ~= 'discard' then
      local size = string.len(cjson.encode(item)) + 1
      if #result > 0 and bytes + size > 8 * 1024 * 1024 then
        -- Undo just this move while ownership is still atomic, keeping FIFO order.
        redis.call('LMOVE', KEYS[3], KEYS[2], string.upper(ARGV[3]), string.upper(ARGV[2]))
        break
      end
      result[#result + 1] = item
      bytes = bytes + size
    end
  end
  return result`;
const ACK_QUEUE = `-- logdrain:ack
  local removed = 0
  for i = 2, #ARGV do removed = removed + redis.call('LREM', KEYS[2], 1, ARGV[i]) end
  return removed`;
const DEAD_LETTER = `-- logdrain:dead-letter
  redis.call('RPUSH', KEYS[3], cjson.encode({queue = KEYS[2], raw = ARGV[2], error = ARGV[3], failed_at = ARGV[4]}))
  return redis.call('LREM', KEYS[2], 1, ARGV[2])`;

export const ANOMALY_PENDING = 'log_anomaly_pending';
// Preserve the earliest pending window and change the generation on every write.
// A concurrent producer cannot have its work erased by an older completed scan.
const MARK_ANOMALIES = `local previous = redis.call('GET', KEYS[#KEYS])
  local since = tonumber(ARGV[2])
  if previous then since = math.min(since, cjson.decode(previous).since) end
  redis.call('SET', KEYS[#KEYS], cjson.encode({since = since, generation = ARGV[3]}))`;

export async function markAnomaliesPending(): Promise<void> {
  await redis.eval('-- logdrain:mark-anomalies\n' + MARK_ANOMALIES, [ANOMALY_PENDING], ['', Date.now() - 3_600_000, randomUUID()]);
}

export async function acknowledge(lease: QueueLease, queue: string, values: string[], anomalySince?: number): Promise<void> {
  for (const chunk of queueChunks(values)) {
    const script = anomalySince === undefined ? ACK_QUEUE : `-- logdrain:ack-embeddings
      ${MARK_ANOMALIES}
      local removed = 0
      for i = 4, #ARGV do removed = removed + redis.call('LREM', KEYS[2], 1, ARGV[i]) end
      return removed`;
    const keys = anomalySince === undefined ? [queue] : [queue, ANOMALY_PENDING];
    const args = anomalySince === undefined ? chunk : [anomalySince, randomUUID(), ...chunk];
    if (await lease.run(script, keys, args) !== chunk.length) throw new Error('Incomplete queue acknowledgement');
  }
}

export async function deadLetter(lease: QueueLease, queue: string, raw: string, reason: string): Promise<void> {
  // Build the envelope inside Redis so large invalid records aren't sent twice.
  if (await lease.run(DEAD_LETTER, [queue, 'log_dead_letter'], [raw, reason, new Date().toISOString()]) !== 1) throw new Error('Incomplete dead-letter transfer');
  console.error('Quarantined invalid queue record:', queue, reason);
}
