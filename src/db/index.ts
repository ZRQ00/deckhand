import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { config } from '../config.js';

mkdirSync(config.dataDir, { recursive: true });
export const db = new Database(path.join(config.dataDir, 'deckhand.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS hosts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'ssh',   -- ssh | local
  name TEXT NOT NULL,
  hostname TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 22,
  username TEXT NOT NULL,
  private_key_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS apps (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  container_name TEXT NOT NULL,
  repo_url TEXT NOT NULL,
  dockerfile TEXT,
  context_dir TEXT,
  probe_url TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(host_id, container_name)
);
CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  ref TEXT NOT NULL,
  sha TEXT,
  image TEXT,
  prev_image TEXT,
  status TEXT NOT NULL,           -- building | deploying | success | failed
  error TEXT,
  log TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS uptime_samples (
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  http_code INTEGER,
  ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_uptime_app_ts ON uptime_samples(app_id, ts);
CREATE INDEX IF NOT EXISTS idx_deployments_app ON deployments(app_id, created_at);
`);

// Databases created before host kinds existed get the column added in place.
const hostCols = db.prepare('PRAGMA table_info(hosts)').all() as Array<{ name: string }>;
if (!hostCols.some((c) => c.name === 'kind')) {
  db.exec(`ALTER TABLE hosts ADD COLUMN kind TEXT NOT NULL DEFAULT 'ssh'`);
}

export interface HostRow {
  id: string;
  kind: 'ssh' | 'local';
  name: string;
  hostname: string;
  port: number;
  username: string;
  private_key_enc: string;
  created_at: number;
}

export interface AppRow {
  id: string;
  host_id: string;
  name: string;
  container_name: string;
  repo_url: string;
  dockerfile: string | null;
  context_dir: string | null;
  probe_url: string | null;
  created_at: number;
}

export interface DeploymentRow {
  id: string;
  app_id: string;
  ref: string;
  sha: string | null;
  image: string | null;
  prev_image: string | null;
  status: 'building' | 'deploying' | 'success' | 'failed';
  error: string | null;
  log: string | null;
  created_at: number;
  finished_at: number | null;
}

export const hosts = {
  list: (): HostRow[] => db.prepare('SELECT * FROM hosts ORDER BY name').all() as HostRow[],
  get: (id: string): HostRow | undefined => db.prepare('SELECT * FROM hosts WHERE id = ?').get(id) as HostRow | undefined,
  insert(v: Omit<HostRow, 'id' | 'created_at'>): HostRow {
    const row: HostRow = { ...v, id: randomUUID(), created_at: Date.now() };
    db.prepare(
      'INSERT INTO hosts (id, kind, name, hostname, port, username, private_key_enc, created_at) VALUES (@id, @kind, @name, @hostname, @port, @username, @private_key_enc, @created_at)',
    ).run(row);
    return row;
  },
  remove: (id: string) => db.prepare('DELETE FROM hosts WHERE id = ?').run(id),
};

export const apps = {
  list: (): AppRow[] => db.prepare('SELECT * FROM apps ORDER BY name').all() as AppRow[],
  listForHost: (hostId: string): AppRow[] =>
    db.prepare('SELECT * FROM apps WHERE host_id = ? ORDER BY name').all(hostId) as AppRow[],
  get: (id: string): AppRow | undefined => db.prepare('SELECT * FROM apps WHERE id = ?').get(id) as AppRow | undefined,
  insert(v: Omit<AppRow, 'id' | 'created_at'>): AppRow {
    const row: AppRow = { ...v, id: randomUUID(), created_at: Date.now() };
    db.prepare(
      `INSERT INTO apps (id, host_id, name, container_name, repo_url, dockerfile, context_dir, probe_url, created_at)
       VALUES (@id, @host_id, @name, @container_name, @repo_url, @dockerfile, @context_dir, @probe_url, @created_at)
       ON CONFLICT(host_id, container_name) DO UPDATE SET
         name = excluded.name, repo_url = excluded.repo_url, dockerfile = excluded.dockerfile,
         context_dir = excluded.context_dir, probe_url = excluded.probe_url`,
    ).run(row);
    return db
      .prepare('SELECT * FROM apps WHERE host_id = ? AND container_name = ?')
      .get(v.host_id, v.container_name) as AppRow;
  },
  remove: (id: string) => db.prepare('DELETE FROM apps WHERE id = ?').run(id),
};

export const deployments = {
  listForApp: (appId: string, limit = 30): DeploymentRow[] =>
    db
      .prepare('SELECT * FROM deployments WHERE app_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(appId, limit) as DeploymentRow[],
  get: (id: string): DeploymentRow | undefined =>
    db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as DeploymentRow | undefined,
  insert(appId: string, ref: string): DeploymentRow {
    const row: DeploymentRow = {
      id: randomUUID(),
      app_id: appId,
      ref,
      sha: null,
      image: null,
      prev_image: null,
      status: 'building',
      error: null,
      log: null,
      created_at: Date.now(),
      finished_at: null,
    };
    db.prepare(
      'INSERT INTO deployments (id, app_id, ref, status, created_at) VALUES (@id, @app_id, @ref, @status, @created_at)',
    ).run(row);
    return row;
  },
  update(id: string, patch: Partial<DeploymentRow>) {
    const allowed = ['sha', 'image', 'prev_image', 'status', 'error', 'log', 'finished_at'] as const;
    const sets: string[] = [];
    const values: Record<string, unknown> = { id };
    for (const key of allowed) {
      if (key in patch) {
        sets.push(`${key} = @${key}`);
        values[key] = patch[key] ?? null;
      }
    }
    if (!sets.length) return;
    db.prepare(`UPDATE deployments SET ${sets.join(', ')} WHERE id = @id`).run(values);
  },
};

export const uptime = {
  insert(appId: string, ok: boolean, httpCode: number | null, ms: number | null) {
    db.prepare('INSERT INTO uptime_samples (app_id, ts, ok, http_code, ms) VALUES (?, ?, ?, ?, ?)').run(
      appId,
      Date.now(),
      ok ? 1 : 0,
      httpCode,
      ms,
    );
    // Keep the table bounded: drop samples older than 7 days.
    db.prepare('DELETE FROM uptime_samples WHERE app_id = ? AND ts < ?').run(appId, Date.now() - 7 * 86_400_000);
  },
  summary(appId: string) {
    const dayAgo = Date.now() - 86_400_000;
    const agg = db
      .prepare('SELECT COUNT(*) AS total, SUM(ok) AS up FROM uptime_samples WHERE app_id = ? AND ts >= ?')
      .get(appId, dayAgo) as { total: number; up: number | null };
    const recent = db
      .prepare('SELECT ts, ok, http_code, ms FROM uptime_samples WHERE app_id = ? ORDER BY ts DESC LIMIT 60')
      .all(appId) as Array<{ ts: number; ok: number; http_code: number | null; ms: number | null }>;
    return {
      windowHours: 24,
      samples: agg.total,
      uptimePercent: agg.total ? Math.round(((agg.up ?? 0) / agg.total) * 1000) / 10 : null,
      recent: recent.reverse(),
    };
  },
};

// ------------------------------------------------- settings, alerts, schedules

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS alert_channels (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- ntfy | discord | telegram
  name TEXT NOT NULL,
  config_enc TEXT NOT NULL,        -- sealed JSON: urls and tokens are secrets
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS alert_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  severity TEXT NOT NULL,          -- bad | warn | ok | info
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  delivery TEXT                    -- JSON: per-channel result
);
CREATE INDEX IF NOT EXISTS idx_alert_events_ts ON alert_events(ts);
CREATE TABLE IF NOT EXISTS backup_schedules (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  container TEXT NOT NULL,
  db TEXT NOT NULL,
  frequency TEXT NOT NULL,         -- 1h | 6h | 12h | daily | weekly
  at_time TEXT NOT NULL,           -- HH:MM in tz
  weekday INTEGER NOT NULL DEFAULT 0,
  tz TEXT NOT NULL,
  keep INTEGER NOT NULL DEFAULT 7,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_status TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(host_id, container, db)
);
`);

export const settings = {
  get<T>(key: string, fallback: T): T {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return fallback;
    try { return JSON.parse(row.value) as T; } catch { return fallback; }
  },
  set(key: string, value: unknown) {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  },
};

export interface AlertChannelRow {
  id: string; kind: string; name: string; config_enc: string; enabled: number; created_at: number;
}

export interface ScheduleRow {
  id: string; host_id: string; container: string; db: string; frequency: string; at_time: string;
  weekday: number; tz: string; keep: number; enabled: number; next_run_at: number | null;
  last_run_at: number | null; last_status: string | null; last_error: string | null; created_at: number;
}
