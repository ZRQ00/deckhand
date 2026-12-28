import { db, type AppRow, type HostRow } from '../db/index.js';
import type { DiscoveredApp } from '../core/provider.js';
import { dockerProvider } from '../providers/docker/index.js';
import { getTransport } from './hosts.js';

/**
 * A single read-only snapshot of the whole fleet, shaped for dashboards
 * (gethomepage's customapi widget in particular).
 *
 * Every container deckhand can discover is listed, not only linked apps.
 * Discovery hits the docker socket, so results are cached per host for
 * DISCOVERY_TTL_MS: a dashboard polling every few seconds costs at most one
 * docker call per host per TTL. If a host stops answering, its last good
 * listing is served and the host is reported as unreachable.
 *
 * Per-container status:
 *   up         linked app whose latest uptime probe passed (fresh)
 *   down       linked app whose latest probe failed (fresh)
 *   unhealthy  docker HEALTHCHECK reports unhealthy
 *   running    running, no probe to say more
 *   stopped    exited / created / dead / paused
 *   restarting restart loop
 */

const STALE_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const DISCOVERY_TTL_MS = 20_000;

type Status = 'up' | 'down' | 'unhealthy' | 'running' | 'stopped' | 'restarting';

const DOT: Record<Status, string> = {
  up: '●', running: '●', down: '○', unhealthy: '◐', stopped: '○', restarting: '◌',
};
/** Problems sort to the top of the dashboard list. */
const RANK: Record<Status, number> = { down: 0, unhealthy: 1, restarting: 2, stopped: 3, up: 4, running: 5 };

interface CacheEntry { at: number; apps: DiscoveredApp[]; ok: boolean; pending?: Promise<void> }
const discoveryCache = new Map<string, CacheEntry>();

export async function discover(host: HostRow): Promise<{ apps: DiscoveredApp[]; ok: boolean }> {
  const now = Date.now();
  const hit = discoveryCache.get(host.id);
  if (hit && now - hit.at < DISCOVERY_TTL_MS) return hit;
  if (hit?.pending) {
    await hit.pending;
    return discoveryCache.get(host.id)!;
  }
  const entry: CacheEntry = hit ?? { at: 0, apps: [], ok: false };
  entry.pending = (async () => {
    try {
      const t = await getTransport(host);
      entry.apps = await dockerProvider.listApps(t);
      entry.ok = true;
    } catch {
      entry.ok = false; // keep the last good listing
    } finally {
      entry.at = Date.now();
      entry.pending = undefined;
    }
  })();
  discoveryCache.set(host.id, entry);
  await entry.pending;
  return entry;
}

/** Docker's "Up 4 days (healthy)" -> approximate seconds running, or null. */
function upSeconds(status: string): number | null {
  const m = /^Up\s+(.*?)(?:\s*\(.*\))?$/i.exec(status.trim());
  if (!m) return null;
  const t = m[1].toLowerCase();
  if (t.startsWith('less than')) return 0;
  const n = /^(about an?|an?|\d+)\s+(second|minute|hour|day|week|month|year)/.exec(t);
  if (!n) return null;
  const qty = /^\d+$/.test(n[1]) ? Number(n[1]) : 1;
  const unit = { second: 1, minute: 60, hour: 3600, day: 86400, week: 604800, month: 2592000, year: 31536000 }[n[2] as 'second'];
  return qty * unit;
}

function compact(sec: number): string {
  if (sec < 60) return 'just started';
  const units: Array<[number, string]> = [[31536000, 'y'], [2592000, 'mo'], [604800, 'w'], [86400, 'd'], [3600, 'h'], [60, 'm']];
  for (const [size, suffix] of units) if (sec >= size) return `${Math.floor(sec / size)}${suffix}`;
  return 'just started';
}

function relative(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  return sec < 60 ? 'just now' : `${compact(sec)} ago`;
}

interface SampleRow { ts: number; ok: number; http_code: number | null; ms: number | null }
interface DeployRow {
  app_name: string; ref: string; sha: string | null;
  status: string; created_at: number; finished_at: number | null;
}

export async function fleetSummary() {
  const now = Date.now();
  const hostRows = db.prepare('SELECT * FROM hosts ORDER BY name').all() as HostRow[];
  const linkedRows = db.prepare('SELECT * FROM apps').all() as AppRow[];
  const linkedBy = new Map(linkedRows.map((a) => [`${a.host_id}\u0000${a.container_name}`, a]));

  const latestSample = db.prepare(
    'SELECT ts, ok, http_code, ms FROM uptime_samples WHERE app_id = ? ORDER BY ts DESC LIMIT 1',
  );
  const dayAgg = db.prepare(
    'SELECT COUNT(*) AS total, SUM(ok) AS up FROM uptime_samples WHERE app_id = ? AND ts >= ?',
  );
  const latestDeploy = db.prepare(
    `SELECT ref, sha FROM deployments WHERE app_id = ? AND status = 'success' ORDER BY created_at DESC LIMIT 1`,
  );

  const discovered = await Promise.all(hostRows.map(async (h) => ({ host: h, ...(await discover(h)) })));
  const multiHost = hostRows.length > 1;

  const items = discovered.flatMap(({ host, apps }) =>
    apps.map((c) => {
      const linked = linkedBy.get(`${host.id}\u0000${c.ref}`);

      let status: Status;
      if (c.state === 'restarting') status = 'restarting';
      else if (c.state !== 'running') status = 'stopped';
      else if (/\(unhealthy\)/i.test(c.status)) status = 'unhealthy';
      else status = 'running';

      let uptime24h: number | null = null;
      let responseMs: number | null = null;
      let build: string | null = c.build?.revision ? c.build.revision.slice(0, 7) : null;

      if (linked) {
        const s = latestSample.get(linked.id) as SampleRow | undefined;
        const agg = dayAgg.get(linked.id, now - DAY_MS) as { total: number; up: number | null };
        if (agg.total) uptime24h = Math.round(((agg.up ?? 0) / agg.total) * 1000) / 10;
        if (status === 'running' && linked.probe_url && s && now - s.ts <= STALE_MS) {
          status = s.ok ? 'up' : 'down';
          responseMs = s.ms;
        }
        const dep = latestDeploy.get(linked.id) as { ref: string; sha: string | null } | undefined;
        if (dep) build = dep.sha ? `${dep.ref}@${dep.sha.slice(0, 7)}` : dep.ref;
      }

      // "Up 4 days (healthy)" -> "4 days"; "Exited (0) 2 hours ago" -> "exited 2 hours ago"
      const since = c.status
        .replace(/\s*\((healthy|unhealthy|health: starting)\)/i, '')
        .replace(/^Up\s+/i, '')
        .replace(/^Exited \(\d+\)\s*/i, 'exited ');

      const parts: string[] = [`${DOT[status]} ${status}`];
      if (uptime24h !== null) parts.push(`${uptime24h}%`);
      else if (since) parts.push(since);
      if (build) parts.push(build);

      const display = c.group ? `${c.group}/${c.name}` : c.name;

      return {
        name: multiHost ? `${host.name}: ${display}` : display,
        service: c.name,
        upSeconds: upSeconds(c.status),
        host: host.name,
        container: c.ref,
        group: c.group ?? null,
        image: c.image,
        state: c.state,
        status,
        linked: Boolean(linked),
        uptime24h,
        responseMs,
        build,
        label: parts.join(' · '),
      };
    }),
  );

  items.sort((a, b) => RANK[a.status] - RANK[b.status] || a.name.localeCompare(b.name));

  const running = items.filter((i) => i.status === 'running' || i.status === 'up').length;
  const stopped = items.filter((i) => i.status === 'stopped').length;
  const problems = items.filter((i) => ['down', 'unhealthy', 'restarting'].includes(i.status)).length;
  const withUptime = items.filter((i) => i.uptime24h !== null);
  const uptime24h = withUptime.length
    ? Math.round((withUptime.reduce((n, i) => n + (i.uptime24h ?? 0), 0) / withUptime.length) * 10) / 10
    : null;

  const last = db
    .prepare(
      `SELECT a.name AS app_name, d.ref, d.sha, d.status, d.created_at, d.finished_at
       FROM deployments d JOIN apps a ON a.id = d.app_id
       ORDER BY d.created_at DESC LIMIT 1`,
    )
    .get() as DeployRow | undefined;

  const deployCounts = db
    .prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM deployments WHERE created_at >= ?`,
    )
    .get(now - DAY_MS) as { total: number; failed: number | null };

  // ---- one row per compose stack (standalone containers are their own stack)
  const stackMap = new Map<string, typeof items>();
  for (const i of items) {
    const key = (multiHost ? `${i.host}: ` : '') + (i.group ?? i.container);
    if (!stackMap.has(key)) stackMap.set(key, []);
    stackMap.get(key)!.push(i);
  }
  const stacks = [...stackMap.entries()].map(([name, members]) => {
    const ok = members.filter((m) => m.status === 'running' || m.status === 'up');
    const bad = members.filter((m) => !(m.status === 'running' || m.status === 'up'));
    const worst = Math.min(...members.map((m) => RANK[m.status]));
    let label: string;
    if (bad.length) {
      const what = bad.map((m) => (members.length > 1 ? `${m.service} ${m.status}` : m.status));
      label = `⚠ ${ok.length}/${members.length} · ${what.join(', ')}`;
    } else {
      // A stack is as fresh as its most recently restarted member.
      const ages = members.map((m) => m.upSeconds).filter((x): x is number => x !== null);
      const count = members.length > 1 ? `${members.length}/${members.length} up` : 'up';
      label = ages.length ? `${count} · ${compact(Math.min(...ages))}` : count;
      const linkedBuild = members.find((m) => m.linked && m.build)?.build;
      if (linkedBuild) label += ` · ${linkedBuild}`;
    }
    const level = worst <= 1 ? 'bad' : worst <= 3 ? 'warn' : 'ok';
    return { name, host: members[0].host, containers: members.length, healthy: ok.length, worst, level, label };
  });
  stacks.sort((a, b) => a.worst - b.worst || a.name.localeCompare(b.name));

  return {
    generatedAt: new Date(now).toISOString(),
    stackCount: stacks.length,
    stacks: stacks.map(({ worst: _w, ...s }) => s),
    lastDeployText: last ? relative(now - (last.finished_at ?? last.created_at)) : 'never',
    hosts: hostRows.length,
    hostsUnreachable: discovered.filter((d) => !d.ok).map((d) => d.host.name),
    containers: items.length,
    running,
    stopped,
    problems,
    runningLabel: `${running}/${items.length}`,
    linkedApps: linkedRows.length,
    uptime24h,
    deploys24h: deployCounts.total,
    failedDeploys24h: deployCounts.failed ?? 0,
    lastDeploy: last
      ? {
          app: last.app_name,
          ref: last.ref,
          sha: last.sha,
          status: last.status,
          at: new Date(last.finished_at ?? last.created_at).toISOString(),
          label: `${last.app_name} ${last.ref}${last.sha ? '@' + last.sha.slice(0, 7) : ''} (${last.status})`,
        }
      : null,
    items,
  };
}
