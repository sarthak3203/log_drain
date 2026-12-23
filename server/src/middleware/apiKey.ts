import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcrypt';
import { query } from '../db';

// Authentication still reads the database and validates the hash every time.
// The DB predicate coordinates processes; this set coalesces concurrent writes
// within a process and is cleared on success or failure.
const usageUpdates = new Set<string>();

export async function apiKeyAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing API key' });
    return;
  }

  const rawKey = authHeader.substring(7);

  try {
    const prefix = rawKey.slice(0, 12);

    const candidates = await query<{
      id: string;
      project_id: string;
      key_hash: string;
      usage_due: boolean;
    }>(
      `SELECT id, project_id, key_hash,
              (last_used IS NULL OR last_used < NOW() - INTERVAL '5 minutes') AS usage_due
       FROM api_keys 
       WHERE key_prefix = $1 AND revoked = FALSE`,
      [prefix]
    );

    let matchedKey: { id: string; project_id: string; usage_due: boolean } | null = null;
    for (const key of candidates) {
      const matches = await bcrypt.compare(rawKey, key.key_hash);
      if (matches) {
        matchedKey = { id: key.id, project_id: key.project_id, usage_due: key.usage_due };
        break;
      }
    }

    if (!matchedKey) {
      res.status(401).json({ error: 'Invalid API key' });
      return;
    }

    req.project_id = matchedKey.project_id;
    req.api_key_id = matchedKey.id;

    if (matchedKey.usage_due && !usageUpdates.has(matchedKey.id)) {
      const id = matchedKey.id;
      usageUpdates.add(id);
      void query(
        `UPDATE api_keys SET last_used = NOW() WHERE id = $1
         AND (last_used IS NULL OR last_used < NOW() - INTERVAL '5 minutes')`,
        [id]
      ).catch(err => console.error('Failed to update last_used:', err))
        .finally(() => usageUpdates.delete(id));
    }

    next();
  } catch (err) {
    console.error('API key auth error:', err);
    res.status(500).json({ error: 'Authentication error' });
  }
}
