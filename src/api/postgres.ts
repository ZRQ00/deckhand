import { createReadStream } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { hosts, type HostRow } from '../db/index.js';
import {
  pgBackupPath, pgCancel, pgCreateBackup, pgDeleteBackup, pgDeleteRow, pgInsertRow, pgListBackups,
  pgOverview, pgQuery, pgRestoreBackup, pgRows, pgTables, pgUpdateRow,
} from '../services/postgres.js';

type P = { id: string; name: string };
type Values = Record<string, string | null>;

function mustHost(id: string): HostRow {
  const h = hosts.get(id);
  if (!h) throw Object.assign(new Error('Unknown host'), { statusCode: 404 });
  return h;
}

function need(v: unknown, what: string): string {
  if (typeof v !== 'string' || !v) throw Object.assign(new Error(`${what} is required`), { statusCode: 400 });
  return v;
}

/** Routes under /api/hosts/:id/containers/:name/pg for Postgres containers. */
export function registerPostgresRoutes(app: FastifyInstance) {
  const base = '/api/hosts/:id/containers/:name/pg';

  app.get(base, async (req) => {
    const { id, name } = req.params as P;
    return pgOverview(mustHost(id), name);
  });

  app.post(`${base}/cancel`, async (req) => {
    const { id, name } = req.params as P;
    const b = req.body as { pid?: number; terminate?: boolean };
    return pgCancel(mustHost(id), name, Number(b?.pid), Boolean(b?.terminate));
  });

  app.get(`${base}/tables`, async (req) => {
    const { id, name } = req.params as P;
    const q = req.query as { db?: string };
    return pgTables(mustHost(id), name, need(q.db, 'db'));
  });

  app.get(`${base}/rows`, async (req) => {
    const { id, name } = req.params as P;
    const q = req.query as Record<string, string>;
    return pgRows(mustHost(id), name, {
      db: need(q.db, 'db'), schema: need(q.schema, 'schema'), table: need(q.table, 'table'),
      limit: Number(q.limit), offset: Number(q.offset), sort: q.sort || undefined, dir: q.dir,
    });
  });

  app.patch(`${base}/rows`, async (req) => {
    const { id, name } = req.params as P;
    const b = req.body as { db?: string; schema?: string; table?: string; pk?: Values; set?: Values };
    return pgUpdateRow(mustHost(id), name, need(b?.db, 'db'), need(b?.schema, 'schema'), need(b?.table, 'table'), b.pk ?? {}, b.set ?? {});
  });

  app.post(`${base}/rows`, async (req) => {
    const { id, name } = req.params as P;
    const b = req.body as { db?: string; schema?: string; table?: string; values?: Values };
    return pgInsertRow(mustHost(id), name, need(b?.db, 'db'), need(b?.schema, 'schema'), need(b?.table, 'table'), b.values ?? {});
  });

  app.delete(`${base}/rows`, async (req) => {
    const { id, name } = req.params as P;
    const b = req.body as { db?: string; schema?: string; table?: string; pk?: Values };
    return pgDeleteRow(mustHost(id), name, need(b?.db, 'db'), need(b?.schema, 'schema'), need(b?.table, 'table'), b.pk ?? {});
  });

  app.post(`${base}/query`, async (req) => {
    const { id, name } = req.params as P;
    const b = req.body as { db?: string; sql?: string; readOnly?: boolean };
    return pgQuery(mustHost(id), name, need(b?.db, 'db'), String(b?.sql ?? ''), b?.readOnly !== false);
  });

  app.get(`${base}/backups`, async (req) => {
    const { id, name } = req.params as P;
    return pgListBackups(mustHost(id), name);
  });

  app.post(`${base}/backups`, async (req) => {
    const { id, name } = req.params as P;
    const b = req.body as { db?: string };
    return pgCreateBackup(mustHost(id), name, need(b?.db, 'db'));
  });

  app.get(`${base}/backups/:file`, async (req, reply) => {
    const { id, name, file } = req.params as P & { file: string };
    const p = pgBackupPath(mustHost(id), name, file);
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', `attachment; filename="${file}"`);
    return reply.send(createReadStream(p));
  });

  app.delete(`${base}/backups/:file`, async (req) => {
    const { id, name, file } = req.params as P & { file: string };
    return pgDeleteBackup(mustHost(id), name, file);
  });

  app.post(`${base}/restore`, async (req) => {
    const { id, name } = req.params as P;
    const b = req.body as { file?: string; db?: string };
    return pgRestoreBackup(mustHost(id), name, need(b?.file, 'file'), need(b?.db, 'db'));
  });
}
