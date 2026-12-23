import 'dotenv/config';
import { startFlushWorker } from './flushWorker';
import { startEmbeddingWorker } from './embeddingWorker';
import { startAnomalyWorker } from './anomalyWorker';
import cron from 'node-cron';
import { db, query } from '../db';
import { redis } from '../redis';

console.log('Starting background workers...');
const stops = [startFlushWorker(), startEmbeddingWorker(), startAnomalyWorker()];
let stopping = false;
let retention: Promise<void> | undefined;
const retentionTask = cron.schedule('0 2 * * *', () => {
  if (stopping || retention) return;
  retention = query(`DELETE FROM logs WHERE timestamp < NOW() - INTERVAL '30 days'`)
    .then(() => { console.log('Retention cleanup completed'); })
    .catch(() => { console.error('Retention cleanup failed'); })
    .finally(() => { retention = undefined; });
});

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log('Stopping worker schedules and draining in-flight work...');
  retentionTask.stop();
  // Compose's grace period must exceed this bound. Unfinished queue records
  // remain recoverable; no acknowledgement occurs merely because we shut down.
  const deadline = setTimeout(() => {
    console.error('Worker drain deadline exceeded; unacknowledged work will recover after lease expiry');
    process.exit(1);
  }, 30_000);
  try {
    await Promise.all([...stops.map(stop => stop()), retention]);
    await Promise.all([db.end(), redis.close()]);
    clearTimeout(deadline);
    process.exit(0);
  } catch {
    clearTimeout(deadline);
    process.exit(1);
  }
}
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
