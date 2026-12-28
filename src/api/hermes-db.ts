import type { FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Hermes's own SQLite database (written by the hermesdb MCP server). Deckhand only ever reads it. */
const DB_PATH = process.env.HERMES_DB_PATH?.trim() || path.join(os.homedir(), '.hermes/data/hermes.db');

type RecordRow = {
  id: number; collection: string; title: string; data: string; source: string;
  created_at: string; updated_at: string; archived_at: string | null;
};
type HistoryRow = { id: number; action: string; before: string | null; reason: string; at: string };

function bad(message: string, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

/** Opened per request, so a restored or replaced database file is picked up without a restart. */
function withDb<T>(fn: (db: Database.Database) => T): T {
  if (!fs.existsSync(DB_PATH)) throw bad(`Hermes database not found at ${DB_PATH}`, 503);
  let db: Database.Database | undefined;
  try {
    db = new Database(DB_PATH, { readonly: true, fileMustExist: true, timeout: 3000 });
    return fn(db);
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode) throw e;
    throw bad(`Could not read the Hermes database: ${(e as Error).message}`, 503);
  } finally {
    db?.close();
  }
}

function parse(text: string | null): unknown {
  if (text == null) return null;
  try { return JSON.parse(text); } catch { return text; }
}

function toRecord(r: RecordRow) {
  return {
    id: r.id, collection: r.collection, title: r.title, data: parse(r.data), source: r.source,
    createdAt: r.created_at, updatedAt: r.updated_at, archivedAt: r.archived_at,
  };
}

function int(v: unknown, fallback: number, max: number): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
}

/** Browse Hermes's saved collections. GET only. Protected by the panel token like every /api route. */
export function registerHermesDbRoutes(app: FastifyInstance) {
  app.get('/api/hermes/collections', async () => withDb((db) => {
    const rows = db.prepare(`
      SELECT c.name, c.description, c.required_fields, c.created_at,
        COALESCE(SUM(r.id IS NOT NULL AND r.archived_at IS NULL), 0) AS active,
        COALESCE(SUM(r.archived_at IS NOT NULL), 0) AS archived,
        MAX(r.updated_at) AS last_updated
      FROM collections c LEFT JOIN records r ON r.collection = c.name
      GROUP BY c.name ORDER BY c.name COLLATE NOCASE
    `).all() as {
      name: string; description: string; required_fields: string; created_at: string;
      active: number; archived: number; last_updated: string | null;
    }[];
    return {
      collections: rows.map((r) => {
        const fields = parse(r.required_fields);
        return {
          name: r.name, description: r.description, fields: Array.isArray(fields) ? fields.map(String) : [],
          createdAt: r.created_at, active: r.active, archived: r.archived, lastUpdated: r.last_updated,
        };
      }),
    };
  }));

  app.get('/api/hermes/collections/:name/records', async (req) => {
    const { name } = req.params as { name: string };
    const q = req.query as Record<string, unknown>;
    const limit = int(q.limit, 50, 200) || 50;
    const offset = int(q.offset, 0, 10_000_000);
    const terms = (typeof q.q === 'string' ? q.q : '').slice(0, 200).split(/\s+/).filter(Boolean).slice(0, 8);

    const where = ['r.collection = ?'];
    const args: unknown[] = [name];
    if (q.archived !== '1') where.push('r.archived_at IS NULL');
    // Every word must appear in the title, the source or a field's value (not in field names).
    for (const t of terms) {
      const like = `%${t.replace(/[\\%_]/g, '\\$&')}%`;
      where.push(`(r.title LIKE ? ESCAPE '\\' OR r.source LIKE ? ESCAPE '\\' OR EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(r.data) THEN r.data ELSE json_array(r.data) END) j
        WHERE j.value LIKE ? ESCAPE '\\'))`);
      args.push(like, like, like);
    }
    const sql = where.join(' AND ');
    return withDb((db) => {
      if (!db.prepare('SELECT 1 FROM collections WHERE name = ?').get(name)) throw bad('Unknown collection', 404);
      const total = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE ${sql}`).get(...args) as { n: number }).n;
      const rows = db.prepare(
        `SELECT r.* FROM records r WHERE ${sql} ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`,
      ).all(...args, limit, offset) as RecordRow[];
      return { total, records: rows.map(toRecord) };
    });
  });

  app.get('/api/hermes/records/:id', async (req) => {
    const id = Number((req.params as { id: string }).id);
    if (!Number.isSafeInteger(id) || id < 1) throw bad('Invalid record id');
    return withDb((db) => {
      const row = db.prepare('SELECT * FROM records WHERE id = ?').get(id) as RecordRow | undefined;
      if (!row) throw bad('Unknown record', 404);
      const history = db.prepare(
        'SELECT id, action, before, reason, at FROM history WHERE record_id = ? ORDER BY id',
      ).all(id) as HistoryRow[];
      return { record: toRecord(row), history: history.map((h) => ({ ...h, before: parse(h.before) })) };
    });
  });
}
