import { Router } from 'express';
import { apiKeyAuth } from '../middleware/apiKey';
import { query } from '../db';
const router = Router();

router.get('/stats', apiKeyAuth, async (req, res) => {
  const { hours = '24' } = req.query as Record<string, string>;
  const parsed = Number.parseInt(hours, 10);
  const hoursNum = Number.isFinite(parsed) ? Math.min(parsed, 168) : 24;
  const [stats] = await query<{
    volume_by_hour: Array<{ hour: string }>;
    error_rates: unknown[];
    project_error_rate_24h: unknown;
    anomaly_count_24h: string;
  }>(
    `WITH scoped AS MATERIALIZED (
       SELECT timestamp, service, level, is_anomaly FROM logs
       WHERE project_id = $1
         AND timestamp > NOW() - (GREATEST($2::int, 24) * INTERVAL '1 hour')
     ), volume AS (
       SELECT date_trunc('hour', timestamp) AS hour, service, level, COUNT(*)::text AS count
       FROM scoped WHERE timestamp > NOW() - ($2::int * INTERVAL '1 hour')
       GROUP BY hour, service, level
     ), rates AS (
       SELECT service, COUNT(*) FILTER (WHERE level = 'ERROR')::text AS errors,
         COUNT(*)::text AS total,
         ROUND(COUNT(*) FILTER (WHERE level = 'ERROR') * 100.0 / COUNT(*), 2)::text AS error_rate_pct
       FROM scoped WHERE timestamp > NOW() - INTERVAL '24 hours' GROUP BY service
     ), summary AS (
       SELECT COUNT(*) FILTER (WHERE level = 'ERROR')::text AS errors, COUNT(*)::text AS total,
         COALESCE(ROUND(COUNT(*) FILTER (WHERE level = 'ERROR') * 100.0 / NULLIF(COUNT(*), 0), 2), 0)::text AS error_rate_pct,
         COUNT(*) FILTER (WHERE is_anomaly = TRUE)::text AS anomalies
       FROM scoped WHERE timestamp > NOW() - INTERVAL '24 hours'
     )
     SELECT COALESCE((SELECT jsonb_agg(to_jsonb(volume) ORDER BY hour) FROM volume), '[]'::jsonb) AS volume_by_hour,
       COALESCE((SELECT jsonb_agg(to_jsonb(rates)) FROM rates), '[]'::jsonb) AS error_rates,
       (SELECT jsonb_build_object('errors', errors, 'total', total, 'error_rate_pct', error_rate_pct) FROM summary) AS project_error_rate_24h,
       (SELECT anomalies FROM summary) AS anomaly_count_24h`,
    [req.project_id, hoursNum]);
  // Nested JSON timestamps use PostgreSQL's formatting; preserve the existing
  // node-postgres Date -> JSON ISO timestamp representation on the wire.
  res.json({ ...stats, volume_by_hour: stats.volume_by_hour.map(row => ({ ...row, hour: new Date(row.hour) })) });
});
export default router;
