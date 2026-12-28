import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { db, type HostRow } from '../db/index.js';
import { shq } from '../core/transport.js';
import { getTransport } from './hosts.js';
import { discover, fleetSummary } from './summary.js';

/**
 * The home page. Everything a person sees on it (title, link groups,
 * bookmarks, which disks to chart) lives in one YAML file so the page can be
 * reshaped without touching code or restarting.
 *
 *   home.yaml          your page, written by the in-panel editor
 *   home.example.yaml  shipped default, used until home.yaml exists
 *
 * Updates to deckhand only ever replace the example, never your file.
 */

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const USER_FILE = path.resolve(process.env.DECKHAND_HOME_FILE ?? path.join(projectRoot, 'home.yaml'));
const EXAMPLE_FILE = path.join(projectRoot, 'home.example.yaml');

// ------------------------------------------------------------------ config

export interface HomeLink {
  name: string;
  href: string;
  description?: string;
  /** Emoji, image URL, or "si:<slug>" for a Simple Icons logo. */
  icon?: string;
  /** Container name to show a live status dot for. */
  container?: string;
  /** Deckhand host name the container lives on. Defaults to stats.host. */
  host?: string;
}

export interface HomeConfig {
  title: string;
  subtitle?: string;
  stats: { host?: string; disks: string[] };
  showStacks: boolean;
  groups: Array<{ name: string; links: HomeLink[] }>;
  bookmarks: Array<{ name: string; links: HomeLink[] }>;
}

class ConfigError extends Error {
  statusCode = 400;
}

function str(v: unknown, where: string, required = false): string | undefined {
  if (v === undefined || v === null || v === '') {
    if (required) throw new ConfigError(`${where} is required`);
    return undefined;
  }
  if (typeof v !== 'string' && typeof v !== 'number') throw new ConfigError(`${where} must be text`);
  return String(v);
}

function links(v: unknown, where: string): HomeLink[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new ConfigError(`${where}.links must be a list`);
  return v.map((raw, i) => {
    const w = `${where}.links[${i}]`;
    if (!raw || typeof raw !== 'object') throw new ConfigError(`${w} must be an object with name and href`);
    const r = raw as Record<string, unknown>;
    const href = str(r.href, `${w}.href`, true)!;
    if (!/^(https?:|\/)/i.test(href)) throw new ConfigError(`${w}.href must start with http://, https:// or /`);
    return {
      name: str(r.name, `${w}.name`, true)!,
      href,
      description: str(r.description, `${w}.description`),
      icon: str(r.icon, `${w}.icon`),
      container: str(r.container, `${w}.container`),
      host: str(r.host, `${w}.host`),
    };
  });
}

function sections(v: unknown, key: string) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new ConfigError(`${key} must be a list`);
  return v.map((raw, i) => {
    const w = `${key}[${i}]`;
    if (!raw || typeof raw !== 'object') throw new ConfigError(`${w} must be an object with name and links`);
    const r = raw as Record<string, unknown>;
    return { name: str(r.name, `${w}.name`, true)!, links: links(r.links, w) };
  });
}

/** Parse and validate. Throws ConfigError with a readable path on bad input. */
export function parseHomeConfig(text: string): HomeConfig {
  let doc: unknown;
  try {
    doc = YAML.parse(text) ?? {};
  } catch (e) {
    throw new ConfigError(`YAML syntax: ${(e as Error).message.split('\n')[0]}`);
  }
  if (typeof doc !== 'object' || Array.isArray(doc)) throw new ConfigError('The file must be a YAML mapping');
  const d = doc as Record<string, unknown>;
  const stats = (d.stats ?? {}) as Record<string, unknown>;
  const disks = stats.disks ?? ['/'];
  if (!Array.isArray(disks) || disks.some((x) => typeof x !== 'string' || !x.startsWith('/'))) {
    throw new ConfigError('stats.disks must be a list of absolute paths, e.g. [/, /mnt/storage]');
  }
  return {
    title: str(d.title, 'title') ?? 'home',
    subtitle: str(d.subtitle, 'subtitle'),
    stats: { host: str(stats.host, 'stats.host'), disks: disks as string[] },
    showStacks: d.showStacks !== false,
    groups: sections(d.groups, 'groups'),
    bookmarks: sections(d.bookmarks, 'bookmarks'),
  };
}

export function readHomeConfigText(): { yaml: string; source: 'home.yaml' | 'home.example.yaml' | 'empty'; path: string } {
  if (existsSync(USER_FILE)) return { yaml: readFileSync(USER_FILE, 'utf8'), source: 'home.yaml', path: USER_FILE };
  if (existsSync(EXAMPLE_FILE)) return { yaml: readFileSync(EXAMPLE_FILE, 'utf8'), source: 'home.example.yaml', path: USER_FILE };
  return { yaml: 'title: home\ngroups: []\nbookmarks: []\n', source: 'empty', path: USER_FILE };
}

export function saveHomeConfigText(text: string): HomeConfig {
  const parsed = parseHomeConfig(text); // refuse to save anything that would break the page
  const tmp = `${USER_FILE}.tmp`;
  writeFileSync(tmp, text.endsWith('\n') ? text : text + '\n');
  renameSync(tmp, USER_FILE);
  return parsed;
}

// ------------------------------------------------------------------- stats

interface SystemStats {
  host: string;
  cpuPercent: number | null;
  load1: number | null;
  cores: number | null;
  mem: { totalBytes: number; availableBytes: number } | null;
  disks: Array<{ path: string; totalBytes: number; freeBytes: number } | { path: string; error: string }>;
}

const STATS_TTL_MS = 5_000;
const statsCache = new Map<string, { at: number; key: string; value: SystemStats; pending?: Promise<SystemStats> }>();

function cpuTotals(line: string): { total: number; idle: number } | null {
  const f = line.trim().split(/\s+/);
  if (f[0] !== 'cpu') return null;
  const n = f.slice(1, 9).map(Number);
  return { total: n.reduce((a, b) => a + b, 0), idle: (n[3] ?? 0) + (n[4] ?? 0) };
}

async function readStats(host: HostRow, disks: string[]): Promise<SystemStats> {
  const t = await getTransport(host);
  // One round trip: two /proc/stat samples 300ms apart give an honest CPU %.
  const cmd = [
    'head -1 /proc/stat', 'sleep 0.3', 'head -1 /proc/stat',
    'echo ---', 'cat /proc/loadavg', 'nproc 2>/dev/null || echo',
    'echo ---', "grep -E '^(MemTotal|MemAvailable):' /proc/meminfo",
    ...disks.map((d) => `echo "--- ${d.replace(/["\\$`]/g, '')}"; df -kP -- ${shq(d)} 2>&1 | tail -1`),
  ].join('; ');
  const res = await t.exec(cmd, { timeoutMs: 10_000 });
  const parts = res.stdout.split(/^---\s?/m);

  const [s1, s2] = parts[0].trim().split('\n').map(cpuTotals);
  let cpuPercent: number | null = null;
  if (s1 && s2 && s2.total > s1.total) {
    cpuPercent = Math.round((1 - (s2.idle - s1.idle) / (s2.total - s1.total)) * 1000) / 10;
  }

  const [loadLine = '', coresLine = ''] = (parts[1] ?? '').trim().split('\n');
  const load1 = Number(loadLine.split(/\s+/)[0]);
  const cores = Number(coresLine.trim());

  const kb = (re: RegExp) => Number(re.exec(parts[2] ?? '')?.[1] ?? NaN) * 1024;
  const totalBytes = kb(/MemTotal:\s+(\d+)/);
  const availableBytes = kb(/MemAvailable:\s+(\d+)/);

  const diskOut = disks.map((d, i) => {
    const line = (parts[3 + i] ?? '').split('\n').slice(1).join('\n').trim();
    const f = line.split(/\s+/);
    const total = Number(f[1]) * 1024;
    const free = Number(f[3]) * 1024;
    if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0) {
      return { path: d, error: line.replace(/^df:\s*/, '') || 'not mounted' };
    }
    return { path: d, totalBytes: total, freeBytes: free };
  });

  return {
    host: host.name,
    cpuPercent,
    load1: Number.isFinite(load1) ? load1 : null,
    cores: Number.isFinite(cores) && cores > 0 ? cores : null,
    mem: Number.isFinite(totalBytes) && Number.isFinite(availableBytes) ? { totalBytes, availableBytes } : null,
    disks: diskOut,
  };
}

async function systemStats(host: HostRow, disks: string[]): Promise<SystemStats | { host: string; error: string }> {
  const key = disks.join('\u0000');
  const hit = statsCache.get(host.id);
  if (hit && hit.key === key && Date.now() - hit.at < STATS_TTL_MS) return hit.value;
  if (hit?.pending && hit.key === key) return hit.pending;
  const pending = readStats(host, disks);
  statsCache.set(host.id, { at: hit?.at ?? 0, key, value: hit?.value as SystemStats, pending });
  try {
    const value = await pending;
    statsCache.set(host.id, { at: Date.now(), key, value });
    return value;
  } catch (e) {
    statsCache.delete(host.id);
    return { host: host.name, error: (e as Error).message };
  }
}

// -------------------------------------------------------------- home model

function pickStatsHost(hosts: HostRow[], name?: string): HostRow | undefined {
  if (name) return hosts.find((h) => h.name === name);
  return hosts.find((h) => h.kind === 'local') ?? hosts[0];
}

type LinkStatus = 'running' | 'unhealthy' | 'restarting' | 'stopped' | 'missing' | 'unknown';

export async function homeModel() {
  const { yaml, source } = readHomeConfigText();
  let config: HomeConfig;
  let configError: string | null = null;
  try {
    config = parseHomeConfig(yaml);
  } catch (e) {
    // A broken file should never blank the page: show the error and fall back.
    configError = (e as Error).message;
    config = { title: 'home', stats: { disks: ['/'] }, showStacks: true, groups: [], bookmarks: [] };
  }

  const hosts = db.prepare('SELECT * FROM hosts ORDER BY name').all() as HostRow[];
  const statsHost = pickStatsHost(hosts, config.stats.host);

  // Container status for links, using the same cached discovery as the summary.
  const byHost = new Map<string, Map<string, { state: string; status: string }>>();
  async function containersOn(h: HostRow) {
    if (!byHost.has(h.id)) {
      const { apps, ok } = await discover(h);
      byHost.set(h.id, ok || apps.length ? new Map(apps.map((a) => [a.ref, a])) : new Map());
    }
    return byHost.get(h.id)!;
  }

  async function withStatus(l: HomeLink) {
    if (!l.container) return { ...l, status: null as LinkStatus | null, statusText: null as string | null };
    const h = l.host ? hosts.find((x) => x.name === l.host) : statsHost;
    if (!h) return { ...l, status: 'unknown' as LinkStatus, statusText: `no host named ${l.host ?? '(none)'}` };
    const c = (await containersOn(h)).get(l.container);
    if (!c) return { ...l, status: 'missing' as LinkStatus, statusText: `no container ${l.container}` };
    let status: LinkStatus = 'running';
    if (c.state === 'restarting') status = 'restarting';
    else if (c.state !== 'running') status = 'stopped';
    else if (/\(unhealthy\)/i.test(c.status)) status = 'unhealthy';
    return { ...l, status, statusText: c.status };
  }

  const [groups, stats, summary] = await Promise.all([
    Promise.all(config.groups.map(async (g) => ({ name: g.name, links: await Promise.all(g.links.map(withStatus)) }))),
    statsHost ? systemStats(statsHost, config.stats.disks) : Promise.resolve(null),
    config.showStacks ? fleetSummary() : Promise.resolve(null),
  ]);

  return {
    title: config.title,
    subtitle: config.subtitle ?? null,
    configSource: source,
    configError,
    stats,
    groups,
    bookmarks: config.bookmarks,
    fleet: summary
      ? {
          runningLabel: summary.runningLabel,
          problems: summary.problems,
          stopped: summary.stopped,
          lastDeployText: summary.lastDeployText,
          hostsUnreachable: summary.hostsUnreachable,
          stacks: summary.stacks,
        }
      : null,
  };
}

/**
 * CPU / memory / disk for any host. Uses the home page's disk list for the
 * host the home page charts, and just "/" for the others.
 */
export async function hostSystemStats(host: HostRow) {
  let disks = ['/'];
  try {
    const cfg = parseHomeConfig(readHomeConfigText().yaml);
    const hosts = db.prepare('SELECT * FROM hosts ORDER BY name').all() as HostRow[];
    if (pickStatsHost(hosts, cfg.stats.host)?.id === host.id) disks = cfg.stats.disks;
  } catch { /* broken config: fall back to / */ }
  return systemStats(host, disks);
}
