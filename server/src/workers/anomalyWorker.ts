import 'dotenv/config';
import axios from 'axios';
import { query } from '../db';
import { fireAlert } from '../routes/alerts';
import { redis, withQueueLease, ANOMALY_PENDING, markAnomaliesPending, type QueueLease } from '../redis';

const WORKER_INTERVAL = 5 * 60 * 1000;
const SAMPLE_SIZE = 200;
const PYTHON_ML_URL = process.env.PYTHON_ML_URL || 'http://localhost:8000';
let recoveryNeeded = true;

async function runAnomalies(): Promise<void> {
  try {
    // One startup scan recovers embeddings written by the previous worker. The
    // marker has no TTL and remains until a complete successful scan.
    if (recoveryNeeded) { await markAnomaliesPending(); recoveryNeeded = false; }
    if (!await redis.get(ANOMALY_PENDING)) return;
    await withQueueLease('log_anomaly_worker_lock', 120_000, async lease => {
    // Another worker may have completed the hinted work before we acquired
    // ownership. Read the current generation under the lease before scanning.
    const pending = await redis.get(ANOMALY_PENDING);
    if (!pending) return;
    const { since } = JSON.parse(pending) as { since: number };
    // First check if Python ML service is available
    try {
      await axios.get(`${PYTHON_ML_URL}/health`, { timeout: 3000 });
    } catch (err) {
      console.warn('Python ML service unavailable, skipping anomaly detection');
      throw new Error('Python ML service unavailable');
    }

    const services = await query<{ project_id: string; service: string }>(
      `SELECT DISTINCT project_id, service
       FROM logs
       WHERE timestamp >= $1::timestamptz
         AND embedding IS NOT NULL`, [new Date(since).toISOString()]
    );

    let failed = false;
    for (const { project_id, service } of services) {
      try {
        await lease.assertOwned();
        await detectAnomaliesForService(project_id, service, since, lease);
      } catch { failed = true; }
    }
    if (failed) throw new Error('Anomaly work remains pending');
    await lease.run(`-- logdrain:complete-anomalies
      if redis.call('GET', KEYS[2]) == ARGV[2] then return redis.call('DEL', KEYS[2]) end
      return 0`, [ANOMALY_PENDING], [pending]);
    });
  } catch (err) {
    console.error('Anomaly detection error:', err);
  }
}

async function detectAnomaliesForService(
  project_id: string,
  service: string,
  since: number,
  lease: QueueLease
): Promise<void> {
  try {
    // Fetch recent logs with embeddings
    const recentLogs = await query<{ id: number; embedding: any }>(
      `SELECT id, embedding
       FROM logs
       WHERE project_id = $1
         AND service = $2
         AND embedding IS NOT NULL
         AND timestamp >= $4::timestamptz
       ORDER BY timestamp DESC
       LIMIT $3`,
      [project_id, service, SAMPLE_SIZE, new Date(since).toISOString()]
    );

    if (recentLogs.length < 10) return;

    // Parse embeddings and filter invalid ones
    const validPairs: Array<{ id: number; embedding: number[] }> = [];
    for (const log of recentLogs) {
      try {
        const raw = log.embedding as any;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!Array.isArray(parsed) || parsed.length !== 1536) {
          console.error(`Invalid embedding dimensions for log ${log.id}`);
          continue;
        }
        validPairs.push({ id: log.id, embedding: parsed });
      } catch (e) {
        console.error(`Skipping malformed embedding for log ${log.id}`);
      }
    }

    if (validPairs.length < 10) return;

    // Call Python ML service for IsolationForest detection
    const response = await axios.post(
      `${PYTHON_ML_URL}/detect-anomalies`,
      {
        project_id,
        service,
        log_ids: validPairs.map(p => p.id),
        embeddings: validPairs.map(p => p.embedding),
        contamination: 0.1,
      },
      { timeout: 30000 }  // 30s timeout for large batches
    );

    const { results, anomalies_found } = response.data;

    // Update database with ML results
    for (const result of results) {
      if (result.is_anomaly) {
        await lease.assertOwned();
        await query(
          `UPDATE logs
           SET anomaly_score = $1, is_anomaly = TRUE
           WHERE id = $2 AND project_id = $3 AND is_anomaly = FALSE`,
          [result.anomaly_score, result.log_id, project_id]
        );
      }
    }

    if (anomalies_found > 0) {
      console.log(
        `IsolationForest: ${service} — ${anomalies_found} anomalies found ` +
        `out of ${validPairs.length} logs`
      );

      // Fire alert rules
      try {
        // A null or blank service intentionally matches anomalies from all services.
        const activeRules = await query<{ id: string }>(
          `SELECT id
           FROM alert_rules
           WHERE project_id = $1
             AND active = TRUE
             AND (condition->>'type' = 'anomaly')
             AND (service IS NULL OR BTRIM(service) = '' OR service = $2)`,
          [project_id, service]
        );

        for (const rule of activeRules) {
          await lease.assertOwned();
          await fireAlert(rule.id, project_id, {
            service,
            anomaly_count: anomalies_found,
            algorithm: 'IsolationForest',
            detected_at: new Date().toISOString(),
          });
        }
      } catch (alertErr) {
        console.error('Failed to fire anomaly alerts:', alertErr);
        throw alertErr;
      }
    }
  } catch (err: any) {
    if (err?.response?.data) {
      console.error(
        `Anomaly detection failed for ${service}:`,
        err.response.data
      );
    } else {
      console.error(`Anomaly detection failed for ${service}:`, err.message);
    }
    throw err;
  }
}

let active: Promise<void> | undefined;
export function detectAnomalies(): Promise<void> {
  return active ||= runAnomalies().finally(() => { active = undefined; });
}

let stopWorker: (() => Promise<void>) | undefined;
export function startAnomalyWorker(): () => Promise<void> {
  if (stopWorker) return stopWorker;
  recoveryNeeded = true;
  console.log('Anomaly detection worker started (using Python IsolationForest)');
  void detectAnomalies();
  const timer = setInterval(() => void detectAnomalies(), WORKER_INTERVAL);
  return stopWorker = async () => { clearInterval(timer); await active; stopWorker = undefined; };
}
