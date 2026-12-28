import { readFileSync } from 'node:fs';
import { settings, type HostRow } from '../db/index.js';
import { shq } from '../core/transport.js';
import { getTransport } from './hosts.js';
import { notify } from './notify.js';

/**
 * systemd services: the programs on a host that don't run in Docker.
 *
 *   scope "system"  normal services. Reading needs nothing special;
 *                   start/stop/restart go through `sudo -n`, which only works
 *                   for the exact commands allowed in a sudoers file.
 *   scope "user"    services of the account deckhand connects as
 *                   (`systemctl --user`). No sudo needed.
 */

export type Scope = 'system' | 'user';
export interface UnitRef { scope: Scope; unit: string }
export type Health = 'ok' | 'warn' | 'bad' | 'off';

export interface ServiceInfo extends UnitRef {
  description: string;
  found: boolean;
  health: Health;
  /** Plain wording: running, failed, stopped… */
  status: string;
  why: string | null;
  since: number | null;
  memBytes: number | null;
  pid: number | null;
  restarts: number;
  startsOnBoot: boolean | null;
  oneshot: boolean;
  self: boolean;
}

export class ServiceError extends Error {
  constructor(message: string, public statusCode = 400, public needsSudo = false) { super(message); }
}

const UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9:_.@\\-]{0,200}\.service$/;
const SYSTEMCTL = '/usr/bin/systemctl';

export function checkRef(scope: unknown, unit: unknown): UnitRef {
  if (scope !== 'system' && scope !== 'user') throw new ServiceError('scope must be system or user');
  if (typeof unit !== 'string' || !UNIT_RE.test(unit)) throw new ServiceError('Not a valid service name');
  return { scope, unit };
}

/** systemctl for a scope. A service has no login session, so point --user at its own bus. */
function sc(scope: Scope): string {
  return scope === 'user'
    ? `XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" ${SYSTEMCTL} --user`
    : SYSTEMCTL;
}

const keyOf = (r: UnitRef) => `${r.scope}/${r.unit}`;

// ------------------------------------------------------------- listing

interface ListedUnit { unit: string; active: string; sub: string; description: string }

async function listUnits(host: HostRow, scope: Scope): Promise<ListedUnit[]> {
  const t = await getTransport(host);
  const r = await t.exec(`${sc(scope)} list-units --type=service --all --no-pager --output=json`, { timeoutMs: 15_000 });
  if (r.code !== 0) throw new ServiceError(r.stderr.trim().split('\n')[0] || `systemctl exited with ${r.code}`, 502);
  return (JSON.parse(r.stdout || '[]') as Array<ListedUnit & { load: string }>)
    .filter((u) => u.load !== 'not-found' && UNIT_RE.test(u.unit));
}

/** Everything that could be watched, for the picker. Includes installed services that aren't loaded. */
export async function allServices(host: HostRow) {
  const t = await getTransport(host);
  const out: Array<UnitRef & { state: string; description: string }> = [];
  for (const scope of ['system', 'user'] as const) {
    const seen = new Set<string>();
    try {
      for (const u of await listUnits(host, scope)) {
        seen.add(u.unit);
        out.push({ scope, unit: u.unit, state: u.active === 'active' ? u.sub : u.active, description: u.description });
      }
      const r = await t.exec(`${sc(scope)} list-unit-files --type=service --no-pager --output=json`, { timeoutMs: 15_000 });
      if (r.code === 0) {
        for (const f of JSON.parse(r.stdout || '[]') as Array<{ unit_file: string; state: string }>) {
          if (seen.has(f.unit_file) || !UNIT_RE.test(f.unit_file) || f.unit_file.includes('@.') || f.state === 'alias') continue;
          out.push({ scope, unit: f.unit_file, state: 'not running', description: '' });
        }
      }
    } catch (e) {
      if (scope === 'system') throw e; // user services are optional: the account may have none
    }
  }
  return out.sort((a, b) => a.unit.localeCompare(b.unit));
}

// ------------------------------------------------------------- watched

/** Watched without asking the first time the page or monitor sees a host. */
const SUGGESTED = [/^ollama/, /hermes/, /^verichat/, /^syncthing/, /^deckhand/, /^docker\.service$/, /^tailscaled/, /^caddy/, /^ssh\.service$|^sshd\.service$/];

export async function watchedRefs(host: HostRow): Promise<UnitRef[]> {
  const saved = settings.get<UnitRef[] | null>(`services:${host.id}`, null);
  if (saved) return saved;
  const picks: UnitRef[] = [];
  let complete = true;
  for (const scope of ['system', 'user'] as const) {
    let units: ListedUnit[] = [];
    try { units = await listUnits(host, scope); } catch (e) { if (scope === 'system') throw e; complete = false; }
    for (const u of units) {
      // Only ones in use: a leftover that has never run would alert for nothing.
      if ((u.active === 'active' || u.active === 'failed') && SUGGESTED.some((re) => re.test(u.unit))) picks.push({ scope, unit: u.unit });
    }
  }
  // Couldn't see user services (none, or still booting): look again next time rather than saving a list without them.
  if (complete) settings.set(`services:${host.id}`, picks);
  return picks;
}

export function setWatched(host: HostRow, units: unknown): UnitRef[] {
  if (!Array.isArray(units) || units.length > 100) throw new ServiceError('units must be a list of up to 100 services');
  const refs = new Map<string, UnitRef>();
  for (const u of units as Array<Partial<UnitRef> | null>) { const r = checkRef(u?.scope, u?.unit); refs.set(keyOf(r), r); }
  settings.set(`services:${host.id}`, [...refs.values()]);
  return [...refs.values()];
}

// ------------------------------------------------------------- details

const PROPS = ['Id', 'Names', 'Description', 'LoadState', 'ActiveState', 'SubState', 'Result', 'ExecMainStatus', 'MainPID', 'MemoryCurrent',
  'NRestarts', 'ActiveEnterTimestamp', 'InactiveEnterTimestamp', 'UnitFileState', 'Type'];

let selfUnit: string | null | undefined;
/** The service deckhand itself runs as, or null when started by hand. */
function ownUnit(): string | null {
  if (selfUnit === undefined) {
    try { selfUnit = /\/([^/]+\.service)\s*$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1] ?? null; } catch { selfUnit = null; }
  }
  return selfUnit;
}
const isSelf = (host: HostRow, r: UnitRef) => host.kind === 'local' && r.unit === ownUnit();

function reason(p: Record<string, string>): string {
  const code = p.ExecMainStatus && p.ExecMainStatus !== '0' ? ` (exit ${p.ExecMainStatus})` : '';
  return ({
    'exit-code': `it exited with an error${code}`,
    signal: 'it was killed', 'core-dump': 'it crashed', timeout: 'it took too long to start or stop',
    'oom-kill': 'the server ran out of memory', 'start-limit-hit': 'it crashed too many times in a row', watchdog: 'it stopped responding',
  } as Record<string, string>)[p.Result] ?? (p.Result && p.Result !== 'success' ? p.Result : '');
}

function toInfo(host: HostRow, ref: UnitRef, p: Record<string, string>): ServiceInfo {
  const num = (v?: string) => (v && /^\d+$/.test(v) && Number(v) < 2 ** 53 ? Number(v) : null);
  const ts = (v?: string) => { const m = /^@(\d+)/.exec(v ?? ''); return m && Number(m[1]) ? Number(m[1]) * 1000 : null; };
  const active = p.ActiveState ?? 'unknown';
  const found = p.LoadState === 'loaded' || p.LoadState === 'masked';
  const oneshot = p.Type === 'oneshot';
  let health: Health = 'off';
  let status = 'stopped';
  if (!found) { health = 'bad'; status = 'not installed'; }
  else if (active === 'active') { health = 'ok'; status = p.SubState === 'exited' ? 'done' : 'running'; }
  else if (active === 'failed') { health = 'bad'; status = 'failed'; }
  else if (p.SubState === 'auto-restart') { health = 'bad'; status = 'restarting after a crash'; }
  else if (active === 'activating' || active === 'reloading') { health = 'warn'; status = 'starting'; }
  else if (active === 'deactivating') { health = 'warn'; status = 'stopping'; }
  else if (oneshot) status = 'idle';
  return {
    ...ref, found, health, status, oneshot,
    description: p.Description ?? '',
    why: health === 'bad' && found ? reason(p) || null : null,
    since: ts(active === 'active' ? p.ActiveEnterTimestamp : p.InactiveEnterTimestamp),
    memBytes: active === 'active' ? num(p.MemoryCurrent) : null,
    pid: num(p.MainPID) || null,
    restarts: num(p.NRestarts) ?? 0,
    startsOnBoot: p.UnitFileState ? /^(enabled|enabled-runtime|static|alias|indirect|generated)$/.test(p.UnitFileState) : null,
    self: isSelf(host, ref),
  };
}

export async function serviceDetails(host: HostRow, refs: UnitRef[]): Promise<ServiceInfo[]> {
  const t = await getTransport(host);
  const found = new Map<string, ServiceInfo>();
  const unreadable = new Set<string>();
  for (const scope of ['system', 'user'] as const) {
    const mine = refs.filter((r) => r.scope === scope);
    if (!mine.length) continue;
    const r = await t.exec(`${sc(scope)} show --timestamp=unix --no-pager -p ${PROPS.join(',')} -- ${mine.map((m) => shq(m.unit)).join(' ')}`, { timeoutMs: 15_000 });
    if (r.code !== 0 && !r.stdout.trim()) {
      if (scope === 'user') { for (const m of mine) unreadable.add(keyOf(m)); continue; }
      throw new ServiceError(`Can't read services on ${host.name}: ${r.stderr.trim().split('\n')[0] || `exit ${r.code}`}`, 502);
    }
    for (const block of r.stdout.split(/\n\s*\n/)) {
      const p: Record<string, string> = {};
      for (const line of block.split('\n')) { const i = line.indexOf('='); if (i > 0) p[line.slice(0, i)] = line.slice(i + 1); }
      // Match by any of its names: asking for an alias answers with the real unit.
      const names = new Set([p.Id, ...(p.Names ?? '').split(' ')]);
      for (const m of mine) if (names.has(m.unit)) found.set(keyOf(m), toInfo(host, m, p));
    }
  }
  return refs.map((r) => {
    const info = found.get(keyOf(r)) ?? toInfo(host, r, {});
    return unreadable.has(keyOf(r)) ? { ...info, health: 'bad', status: "can't be read", why: `no user session for ${host.username} is running` } : info;
  });
}

export async function servicesOverview(host: HostRow) {
  const refs = await watchedRefs(host);
  const watched = await serviceDetails(host, refs);
  const known = new Set(refs.map(keyOf));
  const failed: UnitRef[] = [];
  let userError: string | null = null;
  for (const scope of ['system', 'user'] as const) {
    try {
      for (const u of await listUnits(host, scope)) if (u.active === 'failed' && !known.has(`${scope}/${u.unit}`)) failed.push({ scope, unit: u.unit });
    } catch (e) { if (scope === 'user') userError = (e as Error).message; }
  }
  return { watched, otherFailed: failed.length ? await serviceDetails(host, failed) : [], sudoSetup: sudoSetup(host, watched), userError };
}

// ------------------------------------------------------------- actions

/** Commands to paste once, allowing exactly these services and nothing else. */
function sudoSetup(host: HostRow, list: ServiceInfo[]): string | null {
  const sys = list.filter((s) => s.scope === 'system' && s.found);
  if (!sys.length || !/^[a-z_][a-z0-9_.-]*$/i.test(host.username)) return null;
  const escd = (u: string) => u.replace(/([\\:,=])/g, '\\$1');
  const lines = sys.flatMap((s) => (s.self
    ? [`${SYSTEMCTL} --no-block restart ${escd(s.unit)}`]
    : ['start', 'stop', 'restart'].map((a) => `${SYSTEMCTL} ${a} ${escd(s.unit)}`)))
    .map((c) => `${host.username} ALL=(root) NOPASSWD: ${c}`);
  return [
    `cat > /tmp/deckhand-services <<'EOF'`, ...lines, 'EOF',
    'sudo visudo -cf /tmp/deckhand-services && sudo install -m 440 -o root -g root /tmp/deckhand-services /etc/sudoers.d/deckhand-services',
  ].join('\n');
}

export async function serviceAction(host: HostRow, ref: UnitRef, action: unknown) {
  if (action !== 'start' && action !== 'stop' && action !== 'restart') throw new ServiceError('action must be start, stop or restart');
  if (!(await watchedRefs(host)).some((r) => keyOf(r) === keyOf(ref))) throw new ServiceError('Add this service to the watched list first');
  const self = isSelf(host, ref);
  if (self && action !== 'restart') throw new ServiceError("deckhand can't stop itself: there would be no page left to start it from");

  // Recorded before the command, so the monitor never mistakes this for a crash.
  const wasStopped = settings.get<string[]>('servicesStopped', []).includes(hostKey(host, ref));
  markStopped(host, ref, action === 'stop');
  const t = await getTransport(host);
  // Restarting deckhand kills the process waiting for the answer, so don't wait.
  const args = `${self ? '--no-block ' : ''}${action} ${shq(ref.unit)}`;
  const r = await t.exec(ref.scope === 'user' ? `${sc('user')} ${args}` : `sudo -n ${SYSTEMCTL} ${args}`, { timeoutMs: 120_000 });
  if (r.code !== 0) {
    markStopped(host, ref, wasStopped);
    const err = r.stderr.trim();
    if (ref.scope === 'system' && /password is required|not allowed|may not run|not in the sudoers|sudo: .*not found/i.test(err)) {
      throw new ServiceError("deckhand isn't allowed to control this service yet. Run the one-time setup below on the server.", 403, true);
    }
    throw new ServiceError(err.split('\n')[0] || `systemctl exited with ${r.code}`, 502);
  }
  markStopped(host, ref, action === 'stop'); // again, in case a check ran while it was still stopping
  return { ok: true, self };
}

export async function serviceLogs(host: HostRow, ref: UnitRef): Promise<NodeJS.ReadableStream> {
  const t = await getTransport(host);
  const which = ref.scope === 'user' ? '--user-unit' : '--unit';
  return t.execStream(`exec journalctl ${which}=${shq(ref.unit)} -n 300 -f -o short-iso --no-hostname --no-pager`);
}

// ------------------------------------------------------------- alerts

/**
 * Unlike container alerts, these also cover problems that already existed
 * when deckhand started, so a service that didn't come back after a reboot
 * is reported. What has been reported is saved, so restarting deckhand
 * doesn't repeat it.
 */
const GRACE_MS = Number(process.env.DECKHAND_SERVICE_GRACE_MS ?? 180_000);
/** A service counts as recovered once it has stayed up this long, so a crash loop never does. */
const STEADY_MS = GRACE_MS / 2;
const startedAt = Date.now();
const downTicks = new Map<string, number>();
const restartsSeen = new Map<string, Array<{ at: number; n: number }>>();

const hostKey = (h: HostRow, r: UnitRef) => `service|${h.id}|${keyOf(r)}`;
export const servicesFiring = () => settings.get<string[]>('servicesFiring', []);

function toggle(list: string, key: string, on: boolean) {
  const cur = settings.get<string[]>(list, []);
  if (cur.includes(key) !== on) settings.set(list, on ? [...cur, key] : cur.filter((k) => k !== key));
}
const markStopped = (h: HostRow, r: UnitRef, on: boolean) => toggle('servicesStopped', hostKey(h, r), on);

export async function checkServices(host: HostRow, enabled: boolean, recoveries: boolean) {
  const prefix = `service|${host.id}|`;
  if (!enabled) { for (const k of servicesFiring()) if (k.startsWith(prefix)) toggle('servicesFiring', k, false); return; }
  if (Date.now() - startedAt < GRACE_MS) return; // let everything finish starting after a boot
  const list = await serviceDetails(host, await watchedRefs(host));
  const current = new Set(list.map((s) => hostKey(host, s)));
  for (const k of servicesFiring()) if (k.startsWith(prefix) && !current.has(k)) toggle('servicesFiring', k, false);

  for (const s of list) {
    const key = hostKey(host, s);
    const name = s.unit.replace(/\.service$/, '');
    const firing = servicesFiring().includes(key);
    const stoppedHere = settings.get<string[]>('servicesStopped', []).includes(key);
    if (s.health === 'ok' && stoppedHere) markStopped(host, s, false);

    // Crash loops can look "running" at every check, so also count restarts.
    const seen = (restartsSeen.get(key) ?? []).filter((x) => Date.now() - x.at < 10 * 60_000);
    if (seen.length && s.restarts < seen[seen.length - 1].n) seen.length = 0; // counter was reset
    seen.push({ at: Date.now(), n: s.restarts });
    restartsSeen.set(key, seen);
    const looping = s.restarts - seen[0].n >= 3;

    const down = !stoppedHere && (s.health === 'bad' || (s.health === 'off' && !s.oneshot));
    const ticks = down ? (downTicks.get(key) ?? 0) + 1 : 0;
    downTicks.set(key, ticks);

    // Two checks in a row, so an ordinary restart doesn't alert.
    if (!firing && (ticks >= 2 || looping)) {
      toggle('servicesFiring', key, true);
      const subject = looping ? `${name} on ${host.name} keeps restarting` : `${name} on ${host.name} ${s.status === 'failed' ? 'failed' : s.status === 'stopped' ? 'stopped' : `is ${s.status}`}`;
      const why = looping ? `It restarted ${s.restarts - seen[0].n} times in 10 minutes.` : s.why ? `Reason: ${s.why}.` : 'It is not running.';
      await notify('bad', 'service', subject, `${why} See its logs on deckhand's services page.`);
    } else if (firing && !looping && ((s.health === 'ok' && Date.now() - (s.since ?? 0) >= STEADY_MS) || stoppedHere || (s.oneshot && s.health === 'off'))) {
      toggle('servicesFiring', key, false);
      if (recoveries && !stoppedHere) await notify('ok', 'service', `${name} on ${host.name} is running again`, `${name} is ${s.status}.`);
    }
  }
}
