export interface BufferedLog {
  ingestion_id: string;
  project_id: string;
  level: string;
  message: string;
  service: string;
  timestamp: string;
  metadata: Record<string, unknown>;
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

function validText(value: unknown, max = Infinity): value is string {
  // PostgreSQL UTF8/JSONB cannot store NUL or unpaired UTF16 surrogates.
  return typeof value === 'string' && !/[\u0000\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
    && !value.includes('\u0000') && (max === Infinity || [...value].length <= max);
}

function validJson(value: unknown): boolean {
  if (typeof value === 'string') return validText(value);
  if (typeof value === 'number') return Number.isFinite(value);
  if (value === null || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.every(validJson);
  if (typeof value === 'object' && value) return Object.entries(value).every(([key, item]) => validText(key) && validJson(item));
  return false;
}

export function normalizeLog(value: unknown, project: string, ingestion: string): BufferedLog {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Each log must be an object');
  const log = value as Record<string, unknown>;
  if (!validText(log.message) || !log.message) throw new Error('Each log must have a nonempty string message field');
  const level = log.level || 'INFO';
  const service = log.service || 'unknown';
  const timestamp = log.timestamp || new Date().toISOString();
  const metadata = log.metadata || {};
  if (!isUuid(project) || !isUuid(ingestion)) throw new Error('Invalid log identifiers');
  if (!validText(level, 10) || !validText(service, 100)) throw new Error('Invalid level or service length/encoding');
  if (!validText(timestamp) || !Number.isFinite(Date.parse(timestamp))) throw new Error('Invalid log timestamp');
  const date = /^(\d{4,6})-(\d{2})-(\d{2})(?:[Tt ]|$)/.exec(timestamp);
  if (date) {
    const [, year, month, day] = date.map(Number);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (month < 1 || month > 12 || day < 1 || day > days[month - 1]) throw new Error('Invalid log calendar date');
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || !validJson(metadata)) throw new Error('Invalid log metadata');
  return { ingestion_id: ingestion.toLowerCase(), project_id: project.toLowerCase(), message: log.message, level, service, timestamp, metadata: metadata as Record<string, unknown> };
}

// Only data/constraint errors are isolated. Connectivity, permissions, schema,
// deadlocks and other infrastructure failures leave the whole batch retryable.
export function permanentRecordError(error: unknown): boolean {
  const failure = error as { code?: string; message?: string };
  return ['22001', '22007', '22008', '22P02', '22021', '23502', '23503', '23514'].includes(failure?.code || '')
    || (failure?.code === '54000' && /string is too long for tsvector/i.test(failure.message || ''));
}
