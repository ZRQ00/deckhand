import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { settings, type HostRow } from '../db/index.js';
import { dockerExec, dockerInspectEnv, dockerPutFile, isPostgres } from '../providers/docker/index.js';
import { getTransport } from './hosts.js';

/**
 * Postgres tools for a container, driven entirely through `docker exec`:
 * psql, pg_dump and pg_restore run inside the database's own container and
 * connect over its local socket as POSTGRES_USER. Nothing is exposed on the
 * network and no database password is stored by deckhand.
 *
 * Safety rails:
 *  - every command is an argv array (no shell), so values can't become syntax
 *  - identifiers are double-quoted; values are dollar-quoted with a random tag
 *  - the SQL screen runs read-only unless the caller explicitly opts out
 *  - every statement gets a statement_timeout
 *  - grid edits address exactly one row by its primary key
 */

const SQL_TIMEOUT_MS = 30_000;
const MAX_RESULT_ROWS = 2_000;
const MAX_CELL_CHARS = 400;

class PgError extends Error {
  constructor(message: string, public statusCode = 400) {
    super(message);
  }
}

// ------------------------------------------------------------------ quoting

export function ident(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function literal(value: string | null): string {
  if (value === null) return 'NULL';
  if (value.includes('\0')) throw new PgError('Values cannot contain NUL bytes');
  let tag: string;
  do tag = `dh${randomBytes(4).toString('hex')}`; while (value.includes(`$${tag}$`));
  return `$${tag}$${value}$${tag}$`;
}

// --------------------------------------------------------------------- csv

/**
 * RFC 4180 parse. psql prints NULL and '' identically in CSV, so queries set
 * a random null marker (\pset null) and fields equal to it become null.
 */
export function parseCsv(text: string, nullMarker?: string): Array<Array<string | null>> {
  const rows: Array<Array<string | null>> = [];
  let row: Array<string | null> = [];
  let field = '';
  let quoted = false;
  let inQuotes = false;
  let i = 0;
  const endField = () => { row.push(nullMarker !== undefined && !quoted && field === nullMarker ? null : field); field = ''; quoted = false; };
  while (i < text.length) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"') { inQuotes = true; quoted = true; i++; continue; }
    if (c === ',') { endField(); i++; continue; }
    if (c === '\n' || c === '\r') {
      endField(); rows.push(row); row = [];
      if (c === '\r' && text[i + 1] === '\n') i++;
      i++; continue;
    }
    field += c; i++;
  }
  if (field !== '' || quoted || row.length) { endField(); rows.push(row); }
  return rows;
}

// ---------------------------------------------------------------- connect

interface PgTarget {
  host: HostRow;
  ref: string;
  user: string;
  defaultDb: string;
  env: string[];
}

async function target(host: HostRow, ref: string): Promise<PgTarget> {
  const t = await getTransport(host);
  const info = await dockerInspectEnv(t, ref);
  if (!isPostgres(info.image, info.env)) throw new PgError(`${ref} does not look like a Postgres container`);
  if (!info.running) throw new PgError(`${ref} is not running`, 409);
  const user = info.env.POSTGRES_USER || 'postgres';
  const env = ['PGAPPNAME=deckhand', 'PGCONNECT_TIMEOUT=5'];
  if (info.env.POSTGRES_PASSWORD) env.push(`PGPASSWORD=${info.env.POSTGRES_PASSWORD}`);
  return { host, ref, user, defaultDb: info.env.POSTGRES_DB || user, env };
}

interface RunOpts {
  db?: string;
  readOnly?: boolean;
  timeoutMs?: number;
  /** Suppress command tags (SET, UPDATE 1) so output is pure CSV. */
  quiet?: boolean;
}

interface RawResult {
  ok: boolean;
  nullMarker: string;
  csv: string;
  error: string;
  truncated: boolean;
  ms: number;
}

async function runPsql(tg: PgTarget, sql: string, o: RunOpts = {}): Promise<RawResult> {
  const pgOptions = [
    `-c statement_timeout=${o.timeoutMs ?? SQL_TIMEOUT_MS}`,
    '-c standard_conforming_strings=on',
    ...(o.readOnly ? ['-c default_transaction_read_only=on'] : []),
  ].join(' ');
  const nullMarker = `\u2400dh${randomBytes(6).toString('hex')}`;
  const cmd = ['psql', '-X', '-v', 'ON_ERROR_STOP=1', '--csv', '-P', `null=${nullMarker}`, '-U', tg.user, '-d', o.db || tg.defaultDb];
  if (o.quiet) cmd.push('-q');
  cmd.push('-c', sql);
  const started = Date.now();
  const t = await getTransport(tg.host);
  const r = await dockerExec(t, tg.ref, cmd, { env: [...tg.env, `PGOPTIONS=${pgOptions}`], maxStdoutBytes: 8 * 1024 * 1024 });
  const error = r.stderr
    .split('\n')
    .filter((l) => l.trim() && !/^(NOTICE|WARNING|HINT|DETAIL):/.test(l) || /^(ERROR|FATAL|psql:)/.test(l))
    .join('\n')
    .replace(/^psql:(<stdin>|\/[^:]*)?:?\d*:?\s*/gm, '')
    .trim();
  return { ok: r.code === 0, nullMarker, csv: r.stdout.toString('utf8'), error: r.code === 0 ? '' : error || `psql exited ${r.code}`, truncated: r.truncated, ms: Date.now() - started };
}

/** Internal query: returns rows as objects, throws on error. */
async function query(tg: PgTarget, sql: string, db?: string): Promise<Array<Record<string, string | null>>> {
  const r = await runPsql(tg, sql, { db, quiet: true });
  if (!r.ok) throw new PgError(r.error);
  const [head, ...rows] = parseCsv(r.csv, r.nullMarker);
  if (!head) return [];
  return rows.map((cells) => Object.fromEntries(head.map((h, i) => [h ?? '', cells[i] ?? null])));
}

const num = (v: string | null) => (v === null ? null : Number(v));

// ---------------------------------------------------------------- overview

export async function pgOverview(host: HostRow, ref: string) {
  const tg = await target(host, ref);
  const [[server], databases, activity] = await Promise.all([
    query(tg, `
      SELECT version() AS version,
             current_setting('server_version') AS server_version,
             extract(epoch FROM now() - pg_postmaster_start_time())::bigint AS uptime_s,
             current_setting('max_connections')::int AS max_connections,
             (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND application_name IS DISTINCT FROM 'deckhand') AS connections,
             (SELECT round(100.0 * sum(blks_hit) / nullif(sum(blks_hit) + sum(blks_read), 0), 2) FROM pg_stat_database) AS cache_hit_pct`),
    query(tg, `
      SELECT datname AS name, pg_database_size(datname) AS size_bytes,
             (SELECT count(*) FROM pg_stat_activity a WHERE a.datname = d.datname AND a.application_name IS DISTINCT FROM 'deckhand') AS connections
      FROM pg_database d WHERE datallowconn AND NOT datistemplate ORDER BY datname`),
    query(tg, `
      SELECT pid, usename AS "user", datname AS db, application_name AS app,
             coalesce(client_addr::text, 'local') AS client, state,
             wait_event_type || coalesce(':' || wait_event, '') AS waiting,
             extract(epoch FROM now() - coalesce(query_start, backend_start))::numeric(12,1) AS running_s,
             left(query, 2000) AS query
      FROM pg_stat_activity
      WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()
        AND application_name IS DISTINCT FROM 'deckhand'
      ORDER BY (state = 'idle'), query_start NULLS LAST`),
  ]);
  return {
    user: tg.user,
    defaultDb: tg.defaultDb,
    server: {
      version: server.server_version,
      versionLong: server.version,
      uptimeSeconds: num(server.uptime_s),
      connections: num(server.connections),
      maxConnections: num(server.max_connections),
      cacheHitPercent: num(server.cache_hit_pct),
    },
    databases: databases.map((d) => ({ name: d.name, sizeBytes: num(d.size_bytes), connections: num(d.connections) })),
    activity: activity.map((a) => ({ ...a, pid: num(a.pid), running_s: num(a.running_s) })),
  };
}

export async function pgCancel(host: HostRow, ref: string, pid: number, terminate: boolean) {
  if (!Number.isInteger(pid) || pid <= 0) throw new PgError('pid must be a positive integer');
  const tg = await target(host, ref);
  const fn = terminate ? 'pg_terminate_backend' : 'pg_cancel_backend';
  const [row] = await query(tg, `SELECT ${fn}(${pid}) AS ok`);
  return { ok: row?.ok === 't' };
}

// ------------------------------------------------------------------ browse

export async function pgTables(host: HostRow, ref: string, db: string) {
  const tg = await target(host, ref);
  const rows = await query(tg, `
    SELECT n.nspname AS schema, c.relname AS name,
           CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'matview' WHEN 'f' THEN 'foreign' END AS kind,
           CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END AS est_rows,
           pg_total_relation_size(c.oid) AS size_bytes,
           EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary) AS has_pk
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p','v','m','f')
      AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
    ORDER BY n.nspname = 'public' DESC, n.nspname, c.relname`, db);
  return rows.map((r) => ({
    schema: r.schema, name: r.name, kind: r.kind,
    estRows: num(r.est_rows), sizeBytes: num(r.size_bytes), hasPrimaryKey: r.has_pk === 't',
  }));
}

interface ColumnMeta {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  generated: boolean;
  pkOrder: number | null;
}

async function tableMeta(tg: PgTarget, db: string, schema: string, table: string) {
  const cols = await query(tg, `
    SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
           NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS "default",
           (a.attgenerated <> '' OR a.attidentity = 'a') AS generated,
           array_position(i.indkey::int2[], a.attnum) AS pk_order,
           c.relkind AS relkind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
    LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
    WHERE n.nspname = ${literal(schema)} AND c.relname = ${literal(table)}
    ORDER BY a.attnum`, db);
  if (!cols.length) throw new PgError(`No table ${schema}.${table} in ${db}`, 404);
  const columns: ColumnMeta[] = cols.map((c) => ({
    name: c.name!, type: c.type!, nullable: c.nullable === 't', default: c.default,
    generated: c.generated === 't', pkOrder: c.pk_order === null ? null : Number(c.pk_order),
  }));
  const primaryKey = columns.filter((c) => c.pkOrder !== null).sort((a, b) => a.pkOrder! - b.pkOrder!).map((c) => c.name);
  const relkind = cols[0].relkind;
  return { columns, primaryKey, editable: (relkind === 'r' || relkind === 'p') && primaryKey.length > 0 };
}

export async function pgRows(
  host: HostRow, ref: string,
  q: { db: string; schema: string; table: string; limit?: number; offset?: number; sort?: string; dir?: string },
) {
  const tg = await target(host, ref);
  const meta = await tableMeta(tg, q.db, q.schema, q.table);
  const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
  const offset = Math.max(Number(q.offset) || 0, 0);
  const colNames = meta.columns.map((c) => c.name);
  let order = meta.primaryKey.map(ident).join(', ');
  if (q.sort) {
    if (!colNames.includes(q.sort)) throw new PgError(`Unknown column ${q.sort}`);
    order = `${ident(q.sort)} ${q.dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST` + (order ? `, ${order}` : '');
  }
  const rel = `${ident(q.schema)}.${ident(q.table)}`;
  const r = await runPsql(tg,
    `SELECT * FROM ${rel}${order ? ` ORDER BY ${order}` : ''} LIMIT ${limit + 1} OFFSET ${offset}`,
    { db: q.db, readOnly: true, quiet: true });
  if (!r.ok) throw new PgError(r.error);
  const [, ...raw] = parseCsv(r.csv, r.nullMarker);
  const hasMore = raw.length > limit;
  const rows = raw.slice(0, limit);
  const truncated: Array<[number, number]> = [];
  const cells = rows.map((row, ri) => row.map((v, ci) => {
    if (v !== null && v.length > MAX_CELL_CHARS) { truncated.push([ri, ci]); return v.slice(0, MAX_CELL_CHARS); }
    return v;
  }));
  const [countRow] = await query(tg, `SELECT CASE WHEN reltuples < 0 THEN NULL ELSE reltuples::bigint END AS n FROM pg_class WHERE oid = ${literal(`${rel}`)}::regclass`, q.db);
  return {
    columns: meta.columns,
    primaryKey: meta.primaryKey,
    editable: meta.editable,
    rows: cells,
    truncated,
    offset,
    limit,
    hasMore,
    estRows: num(countRow?.n ?? null),
  };
}

// ---------------------------------------------------------------- editing

type Values = Record<string, string | null>;

function where(meta: { primaryKey: string[] }, pk: Values): string {
  const keys = Object.keys(pk ?? {});
  if (!meta.primaryKey.length) throw new PgError('This table has no primary key, so rows cannot be edited here');
  if (keys.length !== meta.primaryKey.length || !meta.primaryKey.every((k) => k in pk)) {
    throw new PgError(`Row must be identified by its full primary key (${meta.primaryKey.join(', ')})`);
  }
  return meta.primaryKey.map((k) => (pk[k] === null ? `${ident(k)} IS NULL` : `${ident(k)} = ${literal(pk[k])}`)).join(' AND ');
}

function checkCols(meta: { columns: ColumnMeta[] }, values: Values) {
  for (const k of Object.keys(values)) {
    const c = meta.columns.find((x) => x.name === k);
    if (!c) throw new PgError(`Unknown column ${k}`);
    if (c.generated) throw new PgError(`${k} is generated by the database and can't be set`);
    if (values[k] !== null && typeof values[k] !== 'string') throw new PgError(`${k} must be text or null`);
  }
}

async function write(tg: PgTarget, db: string, sql: string) {
  const r = await runPsql(tg, sql, { db, quiet: true });
  if (!r.ok) throw new PgError(r.error);
  const [head, ...rows] = parseCsv(r.csv, r.nullMarker);
  return { columns: head ?? [], rows };
}

export async function pgUpdateRow(host: HostRow, ref: string, db: string, schema: string, table: string, pk: Values, set: Values) {
  const tg = await target(host, ref);
  const meta = await tableMeta(tg, db, schema, table);
  if (!meta.editable) throw new PgError('This table is read-only here (no primary key, or it is a view)');
  if (!set || !Object.keys(set).length) throw new PgError('Nothing to change');
  checkCols(meta, set);
  const assignments = Object.entries(set).map(([k, v]) => `${ident(k)} = ${literal(v)}`).join(', ');
  const out = await write(tg, db, `UPDATE ${ident(schema)}.${ident(table)} SET ${assignments} WHERE ${where(meta, pk)} RETURNING *`);
  if (!out.rows.length) throw new PgError('Row not found. It may have been changed or deleted; reload and try again.', 409);
  return { row: out.rows[0] };
}

export async function pgInsertRow(host: HostRow, ref: string, db: string, schema: string, table: string, values: Values) {
  const tg = await target(host, ref);
  const meta = await tableMeta(tg, db, schema, table);
  if (!meta.editable) throw new PgError('This table is read-only here (no primary key, or it is a view)');
  checkCols(meta, values ?? {});
  const keys = Object.keys(values ?? {});
  const rel = `${ident(schema)}.${ident(table)}`;
  const sql = keys.length
    ? `INSERT INTO ${rel} (${keys.map(ident).join(', ')}) VALUES (${keys.map((k) => literal(values[k])).join(', ')}) RETURNING *`
    : `INSERT INTO ${rel} DEFAULT VALUES RETURNING *`;
  const out = await write(tg, db, sql);
  return { row: out.rows[0] ?? null };
}

export async function pgDeleteRow(host: HostRow, ref: string, db: string, schema: string, table: string, pk: Values) {
  const tg = await target(host, ref);
  const meta = await tableMeta(tg, db, schema, table);
  if (!meta.editable) throw new PgError('This table is read-only here (no primary key, or it is a view)');
  const out = await write(tg, db, `DELETE FROM ${ident(schema)}.${ident(table)} WHERE ${where(meta, pk)} RETURNING 1 AS deleted`);
  if (!out.rows.length) throw new PgError('Row not found. It may already be gone; reload.', 409);
  return { ok: true };
}

// ------------------------------------------------------------------- SQL

const TAG = /^(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COMMENT|BEGIN|COMMIT|ROLLBACK|SET|RESET|VACUUM|ANALYZE|REINDEX|CLUSTER|DO|COPY|SELECT \d+|CALL|LISTEN|NOTIFY|DISCARD|LOCK|REFRESH)\b[\w ]*$/;

export async function pgQuery(host: HostRow, ref: string, db: string, sql: string, readOnly: boolean) {
  if (!sql?.trim()) throw new PgError('Write a query first');
  if (sql.length > 200_000) throw new PgError('Query is too long');
  if (sql.includes('\0')) throw new PgError('Query cannot contain NUL bytes');
  const tg = await target(host, ref);
  const r = await runPsql(tg, sql, { db, readOnly });
  if (!r.ok) {
    const hint = readOnly && /read-only transaction/i.test(r.error)
      ? ' (Read-only is on. Turn it off to change data.)'
      : '';
    return { ok: false, error: r.error + hint, ms: r.ms };
  }

  const text = r.csv.replace(/\n$/, '');
  if (!text) return { ok: true, kind: 'empty' as const, ms: r.ms };
  const lines = text.split('\n');
  if (lines.every((l) => TAG.test(l))) return { ok: true, kind: 'status' as const, status: lines.join('\n'), ms: r.ms };

  const parsed = parseCsv(text, r.nullMarker);
  const [head, ...body] = parsed;
  const width = head.length;
  if (body.some((row) => row.length !== width)) {
    // Several statements printed several result sets; show them as text.
    return { ok: true, kind: 'text' as const, text: text.slice(0, 200_000), ms: r.ms };
  }
  const rows = body.slice(0, MAX_RESULT_ROWS).map((row) =>
    row.map((v) => (v !== null && v.length > MAX_CELL_CHARS * 5 ? v.slice(0, MAX_CELL_CHARS * 5) + '…' : v)));
  return {
    ok: true,
    kind: 'rows' as const,
    columns: head.map((h) => h ?? ''),
    rows,
    rowCount: body.length,
    truncated: body.length > MAX_RESULT_ROWS || r.truncated,
    ms: r.ms,
  };
}

// ----------------------------------------------------------------- backups

const locks = new Set<string>();

/** Root folder for backups: Settings -> backup folder, else DATA_DIR/backups. */
export function backupRoot(): string {
  return path.resolve(settings.get<string>('backupDir', '') || path.join(config.dataDir, 'backups'));
}

function backupDir(host: HostRow, ref: string): string {
  const dir = path.join(backupRoot(), host.id, ref.replace(/[^\w.-]/g, '_'));
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeFile(name: string): string {
  if (!/^[\w.-]+\.dump$/.test(name) || name.includes('..')) throw new PgError('Bad backup name');
  return name;
}

export function pgBackupPath(host: HostRow, ref: string, file: string): string {
  return path.join(backupDir(host, ref), safeFile(file));
}

export function pgListBackups(host: HostRow, ref: string) {
  const dir = backupDir(host, ref);
  return readdirSync(dir)
    .filter((f) => f.endsWith('.dump'))
    .map((f) => {
      const st = statSync(path.join(dir, f));
      return { file: f, db: f.replace(/_\d{8}-\d{6}\.dump$/, ''), sizeBytes: st.size, createdAt: st.mtime.toISOString() };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function pgDeleteBackup(host: HostRow, ref: string, file: string) {
  unlinkSync(pgBackupPath(host, ref, file));
  return { ok: true };
}

async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (locks.has(key)) throw new PgError('A backup or restore is already running for this database container', 409);
  locks.add(key);
  try { return await fn(); } finally { locks.delete(key); }
}

export async function pgCreateBackup(host: HostRow, ref: string, db: string) {
  if (!/^[^\0/\\]{1,63}$/.test(db)) throw new PgError('Bad database name');
  const tg = await target(host, ref);
  return withLock(`${host.id}:${ref}`, async () => {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const file = `${db.replace(/[^\w.-]/g, '_')}_${stamp}.dump`;
    const final = path.join(backupDir(host, ref), file);
    const partial = `${final}.partial`;
    const out = createWriteStream(partial);
    const t = await getTransport(host);
    let r;
    try {
      r = await dockerExec(t, ref, ['pg_dump', '-Fc', '-U', tg.user, '-d', db], {
        env: tg.env,
        onStdout: (chunk) => { out.write(chunk); },
      });
    } finally {
      await new Promise<void>((res) => out.end(res));
    }
    if (r.code !== 0) {
      try { unlinkSync(partial); } catch { /* ignore */ }
      throw new PgError(`pg_dump failed: ${r.stderr.trim() || `exit ${r.code}`}`, 500);
    }
    renameSync(partial, final);
    return pgListBackups(host, ref).find((b) => b.file === file);
  });
}

export async function pgRestoreBackup(host: HostRow, ref: string, file: string, db: string) {
  const src = pgBackupPath(host, ref, file);
  const tg = await target(host, ref);
  return withLock(`${host.id}:${ref}`, async () => {
    const t = await getTransport(host);
    const tmpName = `deckhand-restore-${randomBytes(6).toString('hex')}.dump`;
    const size = statSync(src).size;
    await dockerPutFile(t, ref, '/tmp', tmpName, size, createReadStream(src));
    try {
      const r = await dockerExec(t, ref, [
        'pg_restore', '--clean', '--if-exists', '--no-owner', '-U', tg.user, '-d', db, `/tmp/${tmpName}`,
      ], { env: tg.env });
      // pg_restore exits 1 when it hit errors it skipped past; report them either way.
      return { ok: r.code === 0, exitCode: r.code, output: r.stderr.trim().slice(0, 20_000) };
    } finally {
      // The archive API writes the file as root, so clean up as root too.
      await dockerExec(t, ref, ['rm', '-f', `/tmp/${tmpName}`], { user: '0' }).catch(() => undefined);
    }
  });
}
