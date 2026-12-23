import { query } from '../db';
import { getBatchEmbeddings } from '../services/embedding';
import { redis, withQueueLease, acknowledge, deadLetter, onQueuePush } from '../redis';
import { isUuid } from '../utils/logInput';
import { startQueuePolling } from './queuePolling';

const QUEUE = 'embedding_queue';
const BATCH_SIZE = 100;
interface Job { id: string; project_id: string; raw: string[]; anomalySince: number }
interface StoredLog { id: string; project_id: string; message: string; embedded: boolean }
const jobKey = (job: { id: string; project_id: string }) => `${job.project_id}:${job.id}`;

async function readLogs(jobs: Job[]): Promise<StoredLog[]> {
  return query<StoredLog>(
    `SELECT l.id, l.project_id, l.message, l.embedding IS NOT NULL AS embedded
     FROM logs l JOIN jsonb_to_recordset($1::jsonb) AS j(id bigint, project_id uuid)
     ON l.id = j.id AND l.project_id = j.project_id`,
    [JSON.stringify(jobs.map(({ id, project_id }) => ({ id, project_id })))]);
}

async function runEmbeddings(): Promise<boolean> {
  try {
    if (!await redis.exists(QUEUE)) return false;
    await withQueueLease('log_embedding_worker_lock', 120_000, async lease => {
      // Retain jobs in the existing list until durable completion. A crashed
      // consumer releases ownership by lease expiry, without losing its jobs.
      const rawItems = await lease.run(`-- logdrain:read
        local items = redis.call('LRANGE', KEYS[2], 0, tonumber(ARGV[2]) - 1)
        local result = {}
        local bytes = 1024
        for _, item in ipairs(items) do
          local size = string.len(cjson.encode(item)) + 1
          if #result > 0 and bytes + size > 8 * 1024 * 1024 then break end
          result[#result + 1] = item
          bytes = bytes + size
        end
        return result`, [QUEUE], [BATCH_SIZE]) as string[];
      const jobs = new Map<string, Job>();
      for (const raw of rawItems) {
        let job: Job;
        try {
          const item = JSON.parse(raw);
          const id = String(item?.log_id);
          if ((typeof item.log_id === 'number' && !Number.isSafeInteger(item.log_id)) || !/^[1-9][0-9]{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n || !isUuid(item.project_id)) throw new Error('Invalid job');
          const cutoff = Date.now() - 3_600_000;
          // Legacy jobs have no cutoff. Preserve the original one-hour window;
          // newer jobs retain that window across delayed processing/restarts.
          const anomalySince = Number.isFinite(item.anomaly_since) && item.anomaly_since >= 0
            ? Math.min(cutoff, item.anomaly_since) : cutoff;
          job = { id, project_id: item.project_id.toLowerCase(), raw: [raw], anomalySince };
        } catch {
          await deadLetter(lease, QUEUE, raw, 'Malformed embedding job');
          continue;
        }
        const previous = jobs.get(jobKey(job));
        if (previous) {
          previous.raw.push(raw); previous.anomalySince = Math.min(previous.anomalySince, job.anomalySince);
        } else jobs.set(jobKey(job), job);
      }
      if (!jobs.size) return;
      const stored = await readLogs([...jobs.values()]);
      const found = new Set(stored.map(jobKey));
      for (const job of jobs.values()) if (!found.has(jobKey(job))) {
        for (const raw of job.raw) await deadLetter(lease, QUEUE, raw, 'Project-scoped log no longer exists');
        jobs.delete(jobKey(job));
      }
      const pending = stored.filter(log => !log.embedded);
      const embedPending = async (logs: StoredLog[]): Promise<void> => {
        await lease.assertOwned();
        // Use authoritative scoped DB messages, not untrusted/stale queue text.
        let vectors: number[][];
        try {
          vectors = await getBatchEmbeddings(logs.map(log => log.message));
        } catch (error) {
          const status = (error as { status?: number })?.status;
          // Only request/data rejections are permanent. Authentication, rate
          // limits, timeouts, network errors and server failures stay retryable.
          if (status !== 400 && status !== 413 && status !== 422) throw error;
          if (logs.length > 1) {
            const middle = Math.floor(logs.length / 2);
            await embedPending(logs.slice(0, middle));
            await embedPending(logs.slice(middle));
          } else {
            const key = jobKey(logs[0]);
            for (const raw of jobs.get(key)!.raw) {
              await deadLetter(lease, QUEUE, raw, 'Embedding provider rejected record (HTTP ' + status + ')');
            }
            jobs.delete(key);
          }
          return;
        }
        if (vectors.length !== logs.length || vectors.some(vector => !Array.isArray(vector) || vector.length !== 1536 || !vector.every(value => Number.isFinite(value) && Number.isFinite(Math.fround(value))))) {
          throw new Error('Invalid embedding provider response');
        }
        await lease.assertOwned();
        await query(
          `UPDATE logs AS l SET embedding = v.embedding
           FROM jsonb_populate_recordset(NULL::logs, $1::jsonb) AS v
           WHERE l.id = v.id AND l.project_id = v.project_id AND l.embedding IS NULL
           RETURNING l.id, l.project_id`,
          [JSON.stringify(logs.map((log, i) => ({ id: log.id, project_id: log.project_id, embedding: '[' + vectors[i].join(',') + ']' }))) ]);
      };
      if (pending.length) await embedPending(pending);
      if (!jobs.size) return;
      const completed = await readLogs([...jobs.values()]);
      const done = new Set(completed.filter(log => log.embedded).map(jobKey));
      // The durable marker and acknowledgement are atomic: a crash before this
      // leaves the embedding jobs recoverable, including already stored vectors.
      const since = Math.min(...[...jobs.values()].map(job => job.anomalySince));
      await acknowledge(lease, QUEUE, [...jobs.values()].filter(job => done.has(jobKey(job))).flatMap(job => job.raw), since);
      console.log(`Completed ${done.size} embedding jobs`);
    });
  } catch (error) { console.error('Embedding worker failed; unacknowledged jobs remain retryable:', error); }
  return true;
}

let active: Promise<boolean> | undefined;
export function processEmbeddings(): Promise<boolean> {
  return active ||= runEmbeddings().finally(() => { active = undefined; });
}

let stopWorker: (() => Promise<void>) | undefined;
export function startEmbeddingWorker(): () => Promise<void> {
  if (stopWorker) return stopWorker;
  console.log('Embedding worker started');
  const polling = startQueuePolling(processEmbeddings, 10000);
  const unsubscribe = onQueuePush(QUEUE, () => polling.wake());
  return stopWorker = async () => { unsubscribe(); await polling.stop(); await active; stopWorker = undefined; };
}
