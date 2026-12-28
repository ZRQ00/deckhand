import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { config } from '../config.js';
import { db } from '../db/index.js';

/**
 * Browser sessions and the activity log.
 *
 * The panel token is only ever sent once, to POST /api/login. The browser
 * gets a random session id in a cookie that page scripts can't read. Only a
 * hash of that id is stored, so a copy of the database can't sign anyone in.
 *
 * Sessions end after 7 idle days, after 30 days in any case, on sign-out,
 * and all at once when DECKHAND_TOKEN changes.
 */

const DAY = 86_400_000;
const IDLE_MS = 7 * DAY;
const MAX_MS = 30 * DAY;
const COOKIE = 'deckhand_session';
/** Limits the cookie to deckhand's own API, so other apps behind the same address never receive it. */
const COOKIE_PATH = '/api';

db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,             -- short public id, for the "signed-in browsers" list
  hash TEXT NOT NULL UNIQUE,       -- sha256 of the cookie value
  token_fp TEXT NOT NULL,          -- which DECKHAND_TOKEN it was opened with
  device TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  who TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  ok INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_ts ON activity_log(ts);
`);

export interface SessionRow {
  id: string; hash: string; token_fp: string; device: string; created_at: number; last_seen_at: number;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const tokenFp = createHmac('sha256', config.secret).update(`panel-token:${config.token}`).digest('hex').slice(0, 32);

/** Constant-time comparison that doesn't leak length either. */
export function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

// ------------------------------------------------------------- guessing

/** After 5 wrong tries: wait 30s, doubling up to 15 minutes. */
class Limiter {
  private fails = 0;
  private until = 0;
  waitSeconds(): number { return Math.max(0, Math.ceil((this.until - Date.now()) / 1000)); }
  fail() {
    this.fails++;
    if (this.fails >= 5) this.until = Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** Math.min(10, this.fails - 5));
  }
  reset() { this.fails = 0; this.until = 0; }
}
// Kept apart so a script with a stale token can't lock you out of the login page.
export const loginLimiter = new Limiter();
export const headerLimiter = new Limiter();

// ------------------------------------------------------------- sessions

function deviceName(ua: string): string {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return br && os ? `${br} on ${os}` : br || os || 'Unknown browser';
}

export function createSession(headers: IncomingHttpHeaders): { cookie: string; session: SessionRow } {
  const secret = randomBytes(32).toString('base64url');
  const now = Date.now();
  const session: SessionRow = {
    id: randomBytes(6).toString('hex'), hash: sha(secret), token_fp: tokenFp,
    device: deviceName(String(headers['user-agent'] ?? '')), created_at: now, last_seen_at: now,
  };
  pruneSessions();
  db.prepare('INSERT INTO sessions (id, hash, token_fp, device, created_at, last_seen_at) VALUES (@id, @hash, @token_fp, @device, @created_at, @last_seen_at)').run(session);
  // Caddy hides the original scheme from us, but the browser's Origin has it.
  const secure = String(headers.origin ?? '').startsWith('https://') ? '; Secure' : '';
  return { session, cookie: `${COOKIE}=${secret}; Path=${COOKIE_PATH}; HttpOnly; SameSite=Strict; Max-Age=${MAX_MS / 1000}${secure}` };
}

export const clearCookie = `${COOKIE}=; Path=${COOKIE_PATH}; HttpOnly; SameSite=Strict; Max-Age=0`;

function pruneSessions() {
  const now = Date.now();
  db.prepare('DELETE FROM sessions WHERE last_seen_at < ? OR created_at < ? OR token_fp != ?').run(now - IDLE_MS, now - MAX_MS, tokenFp);
}

function alive(s: SessionRow | undefined): s is SessionRow {
  const now = Date.now();
  return !!s && s.token_fp === tokenFp && now - s.last_seen_at < IDLE_MS && now - s.created_at < MAX_MS;
}

export function sessionFrom(headers: IncomingHttpHeaders): SessionRow | null {
  for (const part of String(headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== COOKIE) continue;
    const s = db.prepare('SELECT * FROM sessions WHERE hash = ?').get(sha(part.slice(eq + 1).trim())) as SessionRow | undefined;
    if (!alive(s)) continue;
    if (Date.now() - s.last_seen_at > 60_000) db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(Date.now(), s.id);
    return s;
  }
  return null;
}

export function sessionAlive(id: string): boolean {
  return alive(db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined);
}

export function listSessions(currentId: string | null) {
  pruneSessions();
  return (db.prepare('SELECT * FROM sessions ORDER BY last_seen_at DESC').all() as SessionRow[]).map((s) => ({
    id: s.id, device: s.device, createdAt: s.created_at, lastSeenAt: s.last_seen_at,
    expiresAt: Math.min(s.created_at + MAX_MS, s.last_seen_at + IDLE_MS), current: s.id === currentId,
  }));
}

export function endSession(id: string) { db.prepare('DELETE FROM sessions WHERE id = ?').run(id); }
export function endOtherSessions(keep: string | null): number {
  return db.prepare('DELETE FROM sessions WHERE id != ?').run(keep ?? '').changes;
}

/**
 * Cookies are sent automatically, so requests that change something (and
 * WebSockets) must also come from deckhand's own pages. Browsers set these
 * headers themselves; another site's script can't fake them.
 */
export function sameOrigin(headers: IncomingHttpHeaders): boolean {
  const site = headers['sec-fetch-site'];
  if (site) return site === 'same-origin';
  try { return new URL(String(headers.origin)).host === headers.host; } catch { return false; }
}

// --------------------------------------------------------- activity log

/** Route -> wording. Anything that changes something and isn't listed is still logged, by its route. */
const LABELS: Record<string, string> = {
  'POST /api/login': 'Signed in',
  'POST /api/logout': 'Signed out',
  'DELETE /api/sessions/:sid': 'Signed out a browser',
  'POST /api/sessions/end-others': 'Signed out all other browsers',
  'PUT /api/home/config': 'Edited the home page',
  'POST /api/hosts': 'Added a host',
  'DELETE /api/hosts/:id': 'Removed a host',
  'POST /api/apps': 'Linked an app',
  'DELETE /api/apps/:id': 'Unlinked an app',
  'POST /api/apps/:id/deploy': 'Started a deploy',
  'POST /api/apps/:id/rollback': 'Started a rollback',
  'PUT /api/hosts/:id/containers/:name/caddy': 'Saved the Caddyfile',
  'PUT /api/alerts/rules': 'Changed alert rules',
  'POST /api/alerts/channels': 'Added an alert channel',
  'PATCH /api/alerts/channels/:cid': 'Changed an alert channel',
  'DELETE /api/alerts/channels/:cid': 'Removed an alert channel',
  'PUT /api/schedules': 'Changed a backup schedule',
  'DELETE /api/schedules/:sid': 'Removed a backup schedule',
  'POST /api/schedules/:sid/run': 'Ran a scheduled backup',
  'PUT /api/settings/backup-dir': 'Changed the backup folder',
  'POST /api/hosts/:id/storage/prune': 'Cleaned up Docker storage',
  'POST /api/hosts/:id/storage/remove': 'Removed a Docker item',
  'PUT /api/power/settings': 'Changed power settings',
  'PUT /api/hosts/:id/services/watched': 'Changed the watched services',
  'PATCH /api/hermes/sessions/:id': 'Renamed a Hermes chat',
  'DELETE /api/hermes/sessions/:id': 'Deleted a Hermes chat',
  'POST /api/files/mkdir': 'Created a folder',
  'POST /api/files/rename': 'Renamed a file or folder',
  'POST /api/files/move': 'Moved files',
  'POST /api/files/delete': 'Moved files to trash',
  'POST /api/files/trash/restore': 'Restored files from trash',
  'POST /api/files/trash/purge': 'Deleted files forever',
  'POST /api/files/lock': 'Locked a folder',
  'POST /api/files/unlock': 'Unlocked a folder',
  'POST /api/files/lock/remove': 'Removed a folder lock',
  'POST /api/files/lock/change': 'Changed a folder password',
};
const PG_LABELS: Record<string, string> = {
  'POST /cancel': 'Stopped a database session',
  'PATCH /rows': 'Edited a database row',
  'POST /rows': 'Added a database row',
  'DELETE /rows': 'Deleted a database row',
  'POST /query': 'Ran SQL',
  'POST /backups': 'Backed up a database',
  'GET /backups/:file': 'Downloaded a database backup',
  'DELETE /backups/:file': 'Deleted a database backup',
  'POST /restore': 'Restored a database',
};
/** Constant background traffic, or not a change at all. */
const QUIET = new Set([
  'POST /api/hermes/chat', 'PUT /api/files/upload', 'POST /api/files/ticket', 'POST /api/files/relock',
  'POST /api/hosts/:id/test',
]);

/**
 * Wording for one finished request, or null when it isn't worth recording.
 * Only a few known-safe body fields are used: never SQL, keys, passwords or
 * file names (those could reveal what's in a locked folder).
 */
export function describe(method: string, route: string, params: Record<string, string>, body: unknown): { action: string; target: string } | null {
  const key = `${method} ${route}`;
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' ? v.slice(0, 120) : '');
  if (QUIET.has(key)) return null;

  const i = route.lastIndexOf('/pg');
  const pgKey = i > 0 ? `${method} ${route.slice(i + 3)}` : '';
  if (pgKey && PG_LABELS[pgKey]) {
    if (pgKey === 'POST /query') return { action: b.readOnly === false ? 'Ran SQL with writing on' : 'Ran read-only SQL', target: [params.name, text(b.db)].filter(Boolean).join(' / ') };
    return { action: PG_LABELS[pgKey], target: [params.name, text(b.db) || params.file].filter(Boolean).join(' / ') };
  }
  if (method === 'GET' || method === 'HEAD') return null;

  if (route.endsWith('/containers/:name/action') || route.endsWith('/services/:scope/:unit/action')) {
    const verb = ({ start: 'Started', stop: 'Stopped', restart: 'Restarted' } as Record<string, string>)[text(b.action)] ?? 'Changed';
    return { action: `${verb} a ${params.unit ? 'service' : 'container'}`, target: params.unit ?? params.name };
  }
  const target = params.name ?? (route === '/api/apps/:id/deploy' ? text(b.ref)
    : route === '/api/hosts' || route === '/api/apps' || route === '/api/alerts/channels' ? text(b.name)
    : route.endsWith('/storage/prune') ? text(b.target) : route.endsWith('/storage/remove') ? text(b.id) : '');
  return { action: LABELS[key] ?? key, target };
}

export function logActivity(who: string, action: string, target: string, ok: boolean) {
  const r = db.prepare('INSERT INTO activity_log (ts, who, action, target, ok) VALUES (?, ?, ?, ?, ?)').run(Date.now(), who, action, target, ok ? 1 : 0);
  if (Number(r.lastInsertRowid) % 100 === 0) db.prepare('DELETE FROM activity_log WHERE id <= ?').run(Number(r.lastInsertRowid) - 5000);
}

export function recentActivity(limit = 200) {
  return (db.prepare('SELECT * FROM activity_log ORDER BY id DESC LIMIT ?').all(limit) as Array<{ id: number; ts: number; who: string; action: string; target: string; ok: number }>)
    .map((r) => ({ ...r, ok: !!r.ok }));
}

/** Live streams outlast the request that opened them, so end them when their session ends. */
export function closeWhenSignedOut(socket: { close(): void; on(ev: 'close', fn: () => void): unknown }, sessionId: string | null) {
  if (!sessionId) return;
  const t = setInterval(() => { if (!sessionAlive(sessionId)) socket.close(); }, 15_000);
  t.unref();
  socket.on('close', () => clearInterval(t));
}
