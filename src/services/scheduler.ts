import { randomUUID } from 'node:crypto';
import { accessSync, constants, mkdirSync } from 'node:fs';
import path from 'node:path';
import { db, hosts, settings, type ScheduleRow } from '../db/index.js';
import { backupRoot, pgCreateBackup, pgDeleteBackup, pgListBackups } from './postgres.js';
import { getRules } from './monitor.js';
import { notify } from './notify.js';

/**
 * Scheduled Postgres backups with retention. Times are stored with the
 * person's time zone (sent by the browser), so "daily at 03:00" means 03:00
 * where they are even though servers usually run on UTC.
 */

const FREQUENCIES = ['1h', '6h', '12h', 'daily', 'weekly'] as const;
type Frequency = typeof FREQUENCIES[number];

class ScheduleError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}

// ------------------------------------------------------------ time zones

function tzOffsetMs(at: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(at));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(at / 1000) * 1000;
}

/** Wall-clock time in tz -> epoch ms (handles DST by re-checking the offset). */
function zoned(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, mo, d, h, mi);
  let t = guess - tzOffsetMs(guess, tz);
  t = guess - tzOffsetMs(t, tz);
  return t;
}

function localParts(at: number, tz: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
  }).formatToParts(new Date(at));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { y: Number(get('year')), mo: Number(get('month')) - 1, d: Number(get('day')), wd };
}

export function nextRun(s: Pick<ScheduleRow, 'frequency' | 'at_time' | 'weekday' | 'tz'>, after = Date.now()): number {
  const [hh, mm] = s.at_time.split(':').map(Number);
  const today = localParts(after, s.tz);
  const anchor = zoned(today.y, today.mo, today.d, hh, mm, s.tz);
  if (s.frequency === '1h' || s.frequency === '6h' || s.frequency === '12h') {
    const step = { '1h': 1, '6h': 6, '12h': 12 }[s.frequency] * 3_600_000;
    let t = anchor - 2 * 86_400_000;
    while (t <= after) t += step;
    return t;
  }
  for (let i = 0; i <= 8; i++) {
    const t = zoned(today.y, today.mo, today.d + i, hh, mm, s.tz);
    if (t <= after) continue;
    if (s.frequency === 'weekly' && localParts(t, s.tz).wd !== s.weekday) continue;
    return t;
  }
  return after + 86_400_000;
}

// --------------------------------------------------------------- storage

function rowToApi(r: ScheduleRow) {
  const host = hosts.get(r.host_id);
  return {
    id: r.id, hostId: r.host_id, hostName: host?.name ?? '?', container: r.container, db: r.db,
    frequency: r.frequency, atTime: r.at_time, weekday: r.weekday, tz: r.tz, keep: r.keep, enabled: Boolean(r.enabled),
    nextRunAt: r.next_run_at ? new Date(r.next_run_at).toISOString() : null,
    lastRunAt: r.last_run_at ? new Date(r.last_run_at).toISOString() : null,
    lastStatus: r.last_status, lastError: r.last_error,
  };
}

export const schedules = {
  list() {
    return (db.prepare('SELECT * FROM backup_schedules ORDER BY container, db').all() as ScheduleRow[]).map(rowToApi);
  },
  get(id: string) {
    return db.prepare('SELECT * FROM backup_schedules WHERE id = ?').get(id) as ScheduleRow | undefined;
  },
  upsert(b: {
    hostId?: string; container?: string; db?: string; frequency?: string; atTime?: string;
    weekday?: number; tz?: string; keep?: number; enabled?: boolean;
  }) {
    if (!b.hostId || !hosts.get(b.hostId)) throw new ScheduleError('Unknown host');
    if (!b.container || !b.db) throw new ScheduleError('container and db are required');
    if (!FREQUENCIES.includes(b.frequency as Frequency)) throw new ScheduleError(`frequency must be one of ${FREQUENCIES.join(', ')}`);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.atTime ?? '')) throw new ScheduleError('time must be HH:MM');
    const tz = b.tz || 'UTC';
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new ScheduleError(`Unknown time zone ${tz}`); }
    const keep = Math.min(365, Math.max(1, Math.round(Number(b.keep) || 7)));
    const weekday = Math.min(6, Math.max(0, Math.round(Number(b.weekday) || 0)));
    const enabled = b.enabled !== false;
    const next = nextRun({ frequency: b.frequency!, at_time: b.atTime!, weekday, tz });

    db.prepare(`
      INSERT INTO backup_schedules (id, host_id, container, db, frequency, at_time, weekday, tz, keep, enabled, next_run_at, created_at)
      VALUES (@id, @host_id, @container, @db, @frequency, @at_time, @weekday, @tz, @keep, @enabled, @next_run_at, @created_at)
      ON CONFLICT(host_id, container, db) DO UPDATE SET
        frequency = excluded.frequency, at_time = excluded.at_time, weekday = excluded.weekday, tz = excluded.tz,
        keep = excluded.keep, enabled = excluded.enabled, next_run_at = excluded.next_run_at
    `).run({
      id: randomUUID(), host_id: b.hostId, container: b.container, db: b.db, frequency: b.frequency, at_time: b.atTime,
      weekday, tz, keep, enabled: enabled ? 1 : 0, next_run_at: next, created_at: Date.now(),
    });
    const row = db.prepare('SELECT * FROM backup_schedules WHERE host_id = ? AND container = ? AND db = ?')
      .get(b.hostId, b.container, b.db) as ScheduleRow;
    return rowToApi(row);
  },
  remove(id: string) {
    db.prepare('DELETE FROM backup_schedules WHERE id = ?').run(id);
  },
};

// ---------------------------------------------------------------- running

const running = new Set<string>();

export async function runSchedule(id: string) {
  const s = schedules.get(id);
  if (!s) throw new ScheduleError('Unknown schedule', 404);
  const host = hosts.get(s.host_id);
  if (!host) throw new ScheduleError('Host is gone', 404);
  if (running.has(id)) throw new ScheduleError('This backup is already running', 409);
  running.add(id);
  const started = Date.now();
  try {
    const made = await pgCreateBackup(host, s.container, s.db);
    // Retention: keep the newest `keep` backups of this database in this container.
    const mine = pgListBackups(host, s.container).filter((b) => b.db === s.db.replace(/[^\w.-]/g, '_'));
    const removed: string[] = [];
    for (const old of mine.slice(s.keep)) { pgDeleteBackup(host, s.container, old.file); removed.push(old.file); }
    db.prepare('UPDATE backup_schedules SET last_run_at = ?, last_status = ?, last_error = NULL WHERE id = ?').run(started, 'success', id);
    if (getRules().backupSucceeded) {
      void notify('info', 'backup', `Backed up ${s.db} on ${s.container}`, `${made?.file} (${((made?.sizeBytes ?? 0) / 2 ** 20).toFixed(1)} MB). ${removed.length ? `Removed ${removed.length} older backup(s).` : ''}`);
    }
    return { ok: true, file: made?.file, removed };
  } catch (e) {
    const msg = (e as Error).message;
    db.prepare('UPDATE backup_schedules SET last_run_at = ?, last_status = ?, last_error = ? WHERE id = ?').run(started, 'failed', msg.slice(0, 2000), id);
    if (getRules().backupFailed) void notify('bad', 'backup', `Backup of ${s.db} on ${s.container} failed`, msg.slice(0, 1500));
    return { ok: false, error: msg };
  } finally {
    running.delete(id);
  }
}

async function tick() {
  const due = db.prepare('SELECT * FROM backup_schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?')
    .all(Date.now()) as ScheduleRow[];
  for (const s of due) {
    // Advance first, so a slow or failing run is never retried in a tight loop.
    db.prepare('UPDATE backup_schedules SET next_run_at = ? WHERE id = ?').run(nextRun(s), s.id);
    if (!running.has(s.id)) await runSchedule(s.id);
  }
}

export function startScheduler(intervalMs = 30_000): void {
  // Schedules missed while deckhand was down run once on start, then resume.
  setTimeout(() => void tick(), 5_000).unref();
  setInterval(() => void tick(), intervalMs).unref();
}

// --------------------------------------------------------- backup folder

export function getBackupSettings() {
  return { backupDir: settings.get<string>('backupDir', ''), effectiveDir: backupRoot() };
}

export function setBackupDir(dir: string) {
  const d = (dir ?? '').trim();
  if (d) {
    if (!path.isAbsolute(d)) throw new ScheduleError('Backup folder must be an absolute path, like /mnt/storage/backups');
    try {
      mkdirSync(d, { recursive: true });
      accessSync(d, constants.W_OK);
    } catch (e) {
      throw new ScheduleError(`deckhand can't write to ${d}: ${(e as Error).message}`);
    }
  }
  settings.set('backupDir', d);
  return getBackupSettings();
}
