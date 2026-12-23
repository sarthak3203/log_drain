import { db } from '../db';
import { redis, withQueueLease, MOVE_QUEUE, acknowledge, deadLetter, pushQueueItems, type QueueLease } from '../redis';
import { normalizeLog, permanentRecordError, type BufferedLog } from '../utils/logInput';
import { startQueuePolling } from './queuePolling';

const BATCH_SIZE = 500;
const INPUT_QUEUE = 'log_buffer';
const PROCESSING_QUEUE = 'log_processing';
interface PersistedLog { id: string; project_id: string; message: string }
interface RecordGroup { log: BufferedLog; raw: string[] }

async function persistLogs(logs: BufferedLog[], lease: QueueLease): Promise<PersistedLog[]> {
  const values: unknown[] = [];
  const placeholders = logs.map(log => {
    const start = values.length;
    values.push(log.ingestion_id, log.project_id, log.level, log.message, log.service, log.timestamp, JSON.stringify(log.metadata));
    return `(${Array.from({ length: 7 }, (_, i) => '$' + (start + i + 1)).join(',')})`;
  });
  await lease.assertOwned();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<PersistedLog>(
      `INSERT INTO logs (ingestion_id, project_id, level, message, service, timestamp, metadata)
       VALUES ${placeholders.join(',')}
       ON CONFLICT (project_id, ingestion_id)
       DO UPDATE SET ingestion_id = EXCLUDED.ingestion_id
       RETURNING id, project_id, message`, values);
    await lease.assertOwned();
    await client.query('COMMIT');
    return result.rows;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

async function persistGroups(groups: RecordGroup[], lease: QueueLease): Promise<void> {
  let persisted: PersistedLog[];
  try { persisted = await persistLogs(groups.map(group => group.log), lease); }
  catch (error) {
    if (!permanentRecordError(error)) throw error;
    if (groups.length > 1) {
      const middle = Math.floor(groups.length / 2);
      await persistGroups(groups.slice(0, middle), lease);
      await persistGroups(groups.slice(middle), lease);
    } else {
      for (const raw of groups[0].raw) await deadLetter(lease, PROCESSING_QUEUE, raw, `Storage rejected record (${(error as { code: string }).code})`);
    }
    return;
  }
  // A failed/ambiguous downstream push leaves claimed records intact. Replays
  // upsert by ingestion ID; the embedding worker skips completed embeddings.
  await lease.assertOwned();
  // Capture eligibility before any embedding outage/restart can age the window.
  const anomalySince = Date.now() - 3_600_000;
  await pushQueueItems('embedding_queue', persisted.map(log => JSON.stringify({ log_id: log.id, project_id: log.project_id, message: log.message, anomaly_since: anomalySince })));
  await acknowledge(lease, PROCESSING_QUEUE, groups.flatMap(group => group.raw));
  console.log(`Flushed ${groups.length} logs to Postgres`);
}

async function runFlush(): Promise<boolean> {
  try {
    // Redis deletes lists when their final member is removed. Both queues must
    // be absent for EXISTS to return zero; errors must not imply an empty queue.
    if (!await redis.exists(INPUT_QUEUE, PROCESSING_QUEUE)) return false;
    await withQueueLease('log_flush_worker_lock', 120_000, async lease => {
      await lease.run(MOVE_QUEUE, [PROCESSING_QUEUE, INPUT_QUEUE], ['right', 'left', BATCH_SIZE, 'discard']);
      const rawLogs = await lease.run(MOVE_QUEUE, [INPUT_QUEUE, PROCESSING_QUEUE], ['left', 'right', BATCH_SIZE]) as string[];
      const groups = new Map<string, RecordGroup>();
      for (const raw of rawLogs) {
        let log: BufferedLog;
        try {
          const parsed = JSON.parse(raw);
          log = normalizeLog(parsed, parsed?.project_id, parsed?.ingestion_id);
        } catch {
          await deadLetter(lease, PROCESSING_QUEUE, raw, 'Malformed or storage-incompatible log');
          continue;
        }
        const key = `${log.project_id}:${log.ingestion_id}`;
        const group = groups.get(key);
        if (group) group.raw.push(raw); else groups.set(key, { log, raw: [raw] });
      }
      if (groups.size) await persistGroups([...groups.values()], lease);
    });
  } catch (error) { console.error('Flush worker failed; unacknowledged records remain retryable:', error); }
  return true;
}

let active: Promise<boolean> | undefined;
export function flushLogs(): Promise<boolean> {
  return active ||= runFlush().finally(() => { active = undefined; });
}

let stopWorker: (() => Promise<void>) | undefined;
export function startFlushWorker(): () => Promise<void> {
  if (stopWorker) return stopWorker;
  console.log('Flush worker started');
  const polling = startQueuePolling(flushLogs, 2000);
  return stopWorker = async () => { await polling.stop(); await active; stopWorker = undefined; };
}
