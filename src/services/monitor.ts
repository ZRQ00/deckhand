import { apps, db, hosts, settings, type HostRow } from '../db/index.js';
import { discover } from './summary.js';
import { hostSystemStats } from './home.js';
import { notify } from './notify.js';
import { checkServices, servicesFiring } from './systemd.js';
import { getTransport } from './hosts.js';
import { dockerFollowEvents, type DockerEvent } from '../providers/docker/index.js';

/**
 * Watches hosts every minute and raises an alert when something *changes*
 * for the worse (and, optionally, when it recovers). Edge-triggered on
 * purpose: a container that stays down produces one alert, not one a minute.
 *
 * The first pass after start-up only records a baseline, so restarting
 * deckhand never fires a burst of alerts for things that were already true.
 */

export interface AlertRules {
  containerCrash: boolean;
  unhealthy: boolean;
  restartLoop: boolean;
  hostUnreachable: boolean;
  disk: { enabled: boolean; threshold: number };
  probeDown: { enabled: boolean; failures: number };
  deployFailed: boolean;
  backupFailed: boolean;
  backupSucceeded: boolean;
  serviceDown: boolean;
  recoveries: boolean;
}

export const DEFAULT_RULES: AlertRules = {
  containerCrash: true,
  unhealthy: true,
  restartLoop: true,
  hostUnreachable: true,
  disk: { enabled: true, threshold: 90 },
  probeDown: { enabled: true, failures: 3 },
  deployFailed: true,
  backupFailed: true,
  backupSucceeded: false,
  serviceDown: true,
  recoveries: true,
};

export function getRules(): AlertRules {
  const r = settings.get<Partial<AlertRules>>('alertRules', {});
  return { ...DEFAULT_RULES, ...r, disk: { ...DEFAULT_RULES.disk, ...(r.disk ?? {}) }, probeDown: { ...DEFAULT_RULES.probeDown, ...(r.probeDown ?? {}) } };
}

export function setRules(input: Partial<AlertRules>): AlertRules {
  const cur = getRules();
  const b = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  const next: AlertRules = {
    containerCrash: b(input.containerCrash, cur.containerCrash),
    unhealthy: b(input.unhealthy, cur.unhealthy),
    restartLoop: b(input.restartLoop, cur.restartLoop),
    hostUnreachable: b(input.hostUnreachable, cur.hostUnreachable),
    disk: {
      enabled: b(input.disk?.enabled, cur.disk.enabled),
      threshold: Math.min(99, Math.max(50, Number(input.disk?.threshold ?? cur.disk.threshold) || cur.disk.threshold)),
    },
    probeDown: {
      enabled: b(input.probeDown?.enabled, cur.probeDown.enabled),
      failures: Math.min(30, Math.max(1, Math.round(Number(input.probeDown?.failures ?? cur.probeDown.failures) || cur.probeDown.failures))),
    },
    deployFailed: b(input.deployFailed, cur.deployFailed),
    backupFailed: b(input.backupFailed, cur.backupFailed),
    backupSucceeded: b(input.backupSucceeded, cur.backupSucceeded),
    serviceDown: b(input.serviceDown, cur.serviceDown),
    recoveries: b(input.recoveries, cur.recoveries),
  };
  settings.set('alertRules', next);
  return next;
}

// ------------------------------------------------------- live docker events
// Polling can't see a crash that docker auto-restarts within seconds, so
// container deaths come from docker's event stream, which reports every
// "die" with its exit code, plus "kill" when someone asked for the stop.

const dies = new Map<string, number[]>();      // host|ref -> recent die times
const killedAt = new Map<string, number>();    // host|ref -> last requested kill/stop
const subscriptions = new Map<string, { closed: boolean }>();

function onDockerEvent(h: HostRow, e: DockerEvent) {
  const ref = e.Actor?.Attributes?.name;
  if (!ref) return;
  const key = `${h.id}|${ref}`;
  const where = `${ref} on ${h.name}`;
  const rules = getRules();
  const at = (e.timeNano ? e.timeNano / 1e6 : e.time * 1000) || Date.now();

  if (e.Action === 'kill' || e.Action === 'stop') { killedAt.set(key, at); return; }

  if (e.Action === 'oom') {
    if (rules.containerCrash) raise(`crash|${key}`, 'bad', 'container', `${where} ran out of memory`, `${ref} was killed by the out-of-memory killer. Consider raising its memory limit.`);
    return;
  }

  if (e.Action === 'die') {
    const code = Number(e.Actor.Attributes.exitCode ?? 1);
    const requested = at - (killedAt.get(key) ?? 0) < 30_000 || (intentional.get(key) ?? 0) > Date.now();
    if (requested || code === 0) return;

    if (rules.containerCrash) {
      raise(`crash|${key}`, 'bad', 'container', `${where} crashed (exit ${code})`,
        `${ref} exited with code ${code}${code === 137 ? ' (killed, often out of memory)' : ''}. Check its logs in deckhand.`);
    }
    const recent = (dies.get(key) ?? []).filter((t) => at - t < 10 * 60_000);
    recent.push(at);
    dies.set(key, recent);
    if (rules.restartLoop && recent.length >= 3) {
      raise(`loop|${key}`, 'bad', 'container', `${where} is restart-looping`, `${ref} crashed ${recent.length} times in 10 minutes (last exit ${code}).`);
    }
    return;
  }

  if (e.Action === 'start') {
    clear(`crash|${key}`, 'container', `${where} is running again`, `${ref} started again.`);
  }
}

function ensureEvents(h: HostRow) {
  if (subscriptions.has(h.id)) return;
  const sig = { closed: false };
  subscriptions.set(h.id, sig);
  void (async () => {
    try {
      await dockerFollowEvents(await getTransport(h), (e) => onDockerEvent(h, e), sig);
    } catch { /* host down or docker restarted */ }
    subscriptions.delete(h.id); // next tick reconnects
  })();
}

// ---------------------------------------------------------------- state

interface CState { state: string; unhealthy: boolean }
const containers = new Map<string, CState>();
const hostUp = new Map<string, boolean>();
const firing = new Set<string>();         // alert keys currently in a bad state
const intentional = new Map<string, number>(); // host|ref -> until
let baselined = false;

/** Call when a person (or a deploy) stops a container on purpose. */
export function noteIntentionalStop(hostId: string, ref: string, ms = 10 * 60_000) {
  intentional.set(`${hostId}|${ref}`, Date.now() + ms);
}

function raise(key: string, severity: 'bad' | 'warn', kind: string, subject: string, message: string) {
  if (firing.has(key)) return;
  firing.add(key);
  if (baselined) void notify(severity, kind, subject, message);
}

function clear(key: string, kind: string, subject: string, message: string) {
  if (!firing.has(key)) return;
  firing.delete(key);
  if (baselined && getRules().recoveries) void notify('ok', kind, subject, message);
}

async function checkHost(h: HostRow, rules: AlertRules) {
  const { apps: list, ok } = await discover(h);

  if (rules.hostUnreachable) {
    if (!ok) raise(`host|${h.id}`, 'bad', 'host', `${h.name} is unreachable`, `deckhand could not reach ${h.name} (${h.hostname}). Containers on it are not being watched until it is back.`);
    else clear(`host|${h.id}`, 'host', `${h.name} is reachable again`, `deckhand can reach ${h.name} again.`);
  }
  hostUp.set(h.id, ok);
  if (!ok) return;

  for (const c of list) {
    const key = `${h.id}|${c.ref}`;
    const now: CState = { state: c.state, unhealthy: /\(unhealthy\)/i.test(c.status) };
    const prev = containers.get(key);
    containers.set(key, now);
    const where = `${c.ref} on ${h.name}`;

    if (now.state === 'running' && /^Up (\d+ minutes|About an hour|\d+ hours|\d+ days|\d+ weeks|\d+ months)/.test(c.status)) {
      // Running steadily for a few minutes: any restart loop is over.
      clear(`loop|${key}`, 'container', `${where} stopped restarting`, `${c.ref} has been up for ${c.status.replace(/^Up /, '')}.`);
      dies.delete(key);
    }
    if (!prev) continue;

    if (rules.restartLoop && now.state === 'restarting') {
      raise(`loop|${key}`, 'bad', 'container', `${where} is restart-looping`, `${c.ref} keeps restarting: ${c.status}. Check its logs.`);
    }
    if (rules.unhealthy) {
      if (now.unhealthy) raise(`health|${key}`, 'bad', 'container', `${where} is unhealthy`, `${c.ref} failed its health check: ${c.status}.`);
      else if (now.state === 'running') clear(`health|${key}`, 'container', `${where} is healthy again`, `${c.ref} passes its health check again.`);
    }
  }

  if (rules.disk.enabled) {
    const st = await hostSystemStats(h).catch(() => null);
    if (st && !('error' in st)) {
      for (const d of st.disks) {
        if ('error' in d) continue;
        const used = ((d.totalBytes - d.freeBytes) / d.totalBytes) * 100;
        const key = `disk|${h.id}|${d.path}`;
        const free = `${(d.freeBytes / 2 ** 30).toFixed(1)} GB free of ${(d.totalBytes / 2 ** 30).toFixed(1)} GB`;
        if (used >= rules.disk.threshold) {
          raise(key, used >= 97 ? 'bad' : 'warn', 'disk', `${d.path} on ${h.name} is ${Math.round(used)}% full`, `${free}. Storage in deckhand shows what is using it.`);
        } else if (used < rules.disk.threshold - 3) {
          clear(key, 'disk', `${d.path} on ${h.name} is back to ${Math.round(used)}%`, free);
        }
      }
    }
  }
}

function checkProbes(rules: AlertRules) {
  if (!rules.probeDown.enabled) return;
  const n = rules.probeDown.failures;
  for (const a of apps.list()) {
    if (!a.probe_url) continue;
    const rows = db.prepare('SELECT ok, http_code FROM uptime_samples WHERE app_id = ? ORDER BY ts DESC LIMIT ?').all(a.id, n) as Array<{ ok: number; http_code: number | null }>;
    const key = `probe|${a.id}`;
    if (rows.length >= n && rows.every((r) => !r.ok)) {
      raise(key, 'bad', 'probe', `${a.name} is down`, `${a.probe_url} failed ${n} checks in a row (last: ${rows[0].http_code ?? 'no response'}).`);
    } else if (rows[0]?.ok) {
      clear(key, 'probe', `${a.name} is up again`, `${a.probe_url} answers again.`);
    }
  }
}

async function tick() {
  const rules = getRules();
  const list = hosts.list();
  for (const h of list) {
    ensureEvents(h);
    try { await checkHost(h, rules); } catch { /* next tick */ }
    try { await checkServices(h, rules.serviceDown, rules.recoveries); } catch { /* next tick */ }
  }
  for (const [id, sig] of subscriptions) if (!list.some((h) => h.id === id)) { sig.closed = true; subscriptions.delete(id); }
  checkProbes(rules);
  baselined = true;
}

export function startMonitor(intervalMs = Number(process.env.DECKHAND_MONITOR_INTERVAL_MS) || 60_000): void {
  void tick();
  setInterval(() => void tick(), intervalMs).unref();
}

/** For the UI: what is currently in an alerting state. */
export function firingNow(): string[] {
  return [...firing, ...servicesFiring()];
}
