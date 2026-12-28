import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { config } from '../config.js';
import type { HostRow } from '../db/index.js';
import { dockerExec, dockerInspectEnv, dockerLogsSince, dockerPutFile, isCaddy } from '../providers/docker/index.js';
import { getTransport } from './hosts.js';
import { discover } from './summary.js';

/**
 * Caddy tools for a container, all through docker exec inside the Caddy
 * container itself:
 *   - read the Caddyfile and turn it into a list of routes
 *   - check each upstream is reachable *from Caddy* (same network, same DNS)
 *   - save edits safely: validate -> keep old copy -> swap in -> reload,
 *     and put the old file back (and reload again) if Caddy refuses it
 *   - per-route traffic from Caddy's JSON access log
 */

class CaddyError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}

interface CaddyTarget { host: HostRow; ref: string; configPath: string }

async function target(host: HostRow, ref: string): Promise<CaddyTarget> {
  const info = await dockerInspectEnv(await getTransport(host), ref);
  if (!isCaddy(info.image, info.env)) throw new CaddyError(`${ref} does not look like a Caddy container`);
  if (!info.running) throw new CaddyError(`${ref} is not running`, 409);
  const i = info.cmd.indexOf('--config');
  const configPath = i >= 0 && info.cmd[i + 1] ? info.cmd[i + 1] : '/etc/caddy/Caddyfile';
  return { host, ref, configPath };
}

async function exec(tg: CaddyTarget, cmd: string[], user?: string) {
  return dockerExec(await getTransport(tg.host), tg.ref, cmd, { user, maxStdoutBytes: 4 * 1024 * 1024 });
}

async function readFile(tg: CaddyTarget): Promise<string> {
  const r = await exec(tg, ['cat', tg.configPath]);
  if (r.code !== 0) throw new CaddyError(`Could not read ${tg.configPath}: ${r.stderr.trim()}`, 500);
  return r.stdout.toString('utf8');
}

// ------------------------------------------------------------------ parse

export interface CaddyRoute {
  site: string;
  /** Path pattern, e.g. /dashboard*, or * for "everything else". */
  match: string;
  kind: 'proxy' | 'static' | 'redirect' | 'respond' | 'other';
  upstreams: string[];
  stripsPrefix: boolean;
  line: number;
}

function stripComment(line: string): string {
  let q = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') q = !q;
    if (line[i] === '#' && !q && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function tokens(line: string): string[] {
  return line.match(/"[^"]*"|\S+/g)?.map((t) => t.replace(/^"|"$/g, '')) ?? [];
}

const isMatcher = (t?: string) => !!t && (t.startsWith('/') || t.startsWith('@') || t === '*');

/** A deliberately small Caddyfile reader: enough to list routes, not to validate. */
export function parseCaddyfile(text: string): { routes: CaddyRoute[]; sites: string[]; hasAccessLog: boolean } {
  const routes: CaddyRoute[] = [];
  const sites: string[] = [];
  const named = new Map<string, string>();
  // Stack of open blocks: what kind, and the path matcher that applies inside.
  const stack: Array<{ kind: 'global' | 'site' | 'handle' | 'other'; match?: string; strip?: boolean; site?: string }> = [];
  let hasAccessLog = false;

  const lines = text.split('\n');
  lines.forEach((raw, idx) => {
    const line = stripComment(raw).trim();
    if (!line) return;
    const opens = line.endsWith('{');
    const closes = line === '}' || line.startsWith('}');
    if (closes) { stack.pop(); return; }
    const tk = tokens(opens ? line.slice(0, -1) : line);
    const top = stack[stack.length - 1];

    if (!top) {
      if (opens && tk.length === 0) { stack.push({ kind: 'global' }); return; }
      if (opens) { const site = tk.join(' '); sites.push(site); stack.push({ kind: 'site', site, match: '*' }); return; }
      return;
    }
    if (top.kind === 'global' || top.kind === 'other') {
      if (opens) stack.push({ kind: 'other', site: top.site, match: top.match });
      return;
    }

    const site = top.site ?? '';
    const [dir, ...rest] = tk;

    if (dir.startsWith('@') && rest[0] === 'path' && rest[1]) named.set(dir, rest[1]);
    if (dir === 'log' && top.kind === 'site') hasAccessLog = true;

    if (dir === 'handle' || dir === 'handle_path' || dir === 'route') {
      let m = isMatcher(rest[0]) ? rest[0] : '*';
      if (m.startsWith('@')) m = named.get(m) ?? m;
      if (opens) stack.push({ kind: 'handle', site, match: m === '*' ? top.match : m, strip: dir === 'handle_path' });
      return;
    }

    const own = isMatcher(rest[0]) ? rest.shift()! : undefined;
    let match = own ?? top.match ?? '*';
    if (match.startsWith('@')) match = named.get(match) ?? match;
    const base = { site, match, stripsPrefix: Boolean(top.strip), line: idx + 1 };

    if (dir === 'uri' && rest[0] === 'strip_prefix') top.strip = true;
    if (dir === 'reverse_proxy') routes.push({ ...base, kind: 'proxy', upstreams: rest.filter((x) => !x.startsWith('{')) });
    else if (dir === 'file_server') routes.push({ ...base, kind: 'static', upstreams: [] });
    else if (dir === 'redir') routes.push({ ...base, kind: 'redirect', upstreams: rest.slice(0, 1) });
    else if (dir === 'respond') routes.push({ ...base, kind: 'respond', upstreams: [] });

    if (opens) stack.push({ kind: 'other', site, match });
  });

  // A reverse_proxy block's own directives (header_up etc.) are not routes.
  return { routes, sites, hasAccessLog };
}

function upstreamHost(u: string): { host: string; port: string | null; url: string } {
  const noScheme = u.replace(/^[a-z]+:\/\//i, '');
  const [hostPort] = noScheme.split('/');
  const m = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(hostPort);
  const host = m?.[1] ?? hostPort;
  const port = m?.[2] ?? null;
  const scheme = /^https:/i.test(u) ? 'https' : 'http';
  return { host, port, url: `${scheme}://${hostPort}/` };
}

// ------------------------------------------------------------- overview

export async function caddyOverview(host: HostRow, ref: string) {
  const tg = await target(host, ref);
  const text = await readFile(tg);
  const parsed = parseCaddyfile(text);

  // Which container is behind each upstream? Match by container name or compose service name.
  const { apps } = await discover(host);
  const byName = new Map<string, { ref: string; state: string; status: string; group?: string }>();
  for (const a of apps) {
    byName.set(a.ref, a);
    if (!byName.has(a.name)) byName.set(a.name, a);
  }

  // Reachability, checked from inside Caddy so DNS and networks match what Caddy sees.
  const uniq = [...new Set(parsed.routes.flatMap((r) => (r.kind === 'proxy' ? r.upstreams : [])))];
  const checks = new Map<string, { ok: boolean; code: number | null; error: string | null }>();
  const queue = [...uniq];
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (let u = queue.shift(); u !== undefined; u = queue.shift()) {
      const { url } = upstreamHost(u);
      try {
        // No -q: both GNU and busybox wget print the reason a connection failed.
        const r = await exec(tg, ['wget', '-S', '-O', '/dev/null', '-T', '4', '-t', '1', url]);
        const out = `${r.stderr}\n${r.stdout.toString('utf8')}`;
        const code = /HTTP\/[\d.]+\s+(\d{3})/.exec(out)?.[1];
        if (code) checks.set(u, { ok: true, code: Number(code), error: null });
        else checks.set(u, { ok: false, code: null, error: explainWget(out, r.code) });
      } catch (e) {
        checks.set(u, { ok: false, code: null, error: (e as Error).message });
      }
    }
  }));

  const routes = parsed.routes.map((r) => ({
    ...r,
    targets: r.upstreams.map((u) => {
      const { host: h, port } = upstreamHost(u);
      const local = ['host.docker.internal', 'localhost', '127.0.0.1', '::1'].includes(h);
      const c = local ? undefined : byName.get(h);
      return {
        upstream: u,
        container: c ? { ref: c.ref, state: c.state, status: c.status } : null,
        onHost: local,
        isDeckhand: local && port === String(config.port),
        check: checks.get(u) ?? null,
      };
    }),
  }));

  return { configPath: tg.configPath, caddyfile: text, sites: parsed.sites, hasAccessLog: parsed.hasAccessLog, routes };
}

function explainWget(out: string, exit: number): string {
  const o = out.toLowerCase();
  if (/bad address|name or service not known|unable to resolve|temporary failure in name resolution|resolving .* failed/.test(o)) {
    return 'no such host: Caddy cannot resolve this name (container missing or not on the same network)';
  }
  if (/connection refused/.test(o)) return 'connection refused: the container is up but nothing listens on that port';
  if (/timed out|timeout/.test(o)) return 'timed out';
  if (/no data received|awaiting response\.\.\. *$|empty reply|connection reset/.test(o)) return 'connected, but it did not answer HTTP';
  if (/ssl|tls|certificate/.test(o)) return 'TLS error';
  if (/not found: wget|executable file not found/.test(o)) return 'wget is not available in this container';
  const last = out.split('\n').map((l) => l.trim()).filter(Boolean).pop();
  return last ? last.replace(/^wget:\s*/, '') : `failed (exit ${exit})`;
}

// ---------------------------------------------------------------- traffic

function routeMatcher(pattern: string): (p: string) => boolean {
  if (pattern === '*' || !pattern) return () => true;
  if (pattern.endsWith('*')) { const pre = pattern.slice(0, -1); return (p) => p.startsWith(pre); }
  return (p) => p === pattern;
}

export async function caddyTraffic(host: HostRow, ref: string, minutes = 60) {
  const tg = await target(host, ref);
  const parsed = parseCaddyfile(await readFile(tg));
  const logs = await dockerLogsSince(await getTransport(host), ref, minutes * 60);

  // Most specific patterns first so /dashboard/api/* wins over /dashboard*.
  const patterns = [...new Set(parsed.routes.map((r) => r.match))]
    .sort((a, b) => (b === '*' ? -1 : a === '*' ? 1 : b.replace('*', '').length - a.replace('*', '').length));
  const matchers = patterns.map((p) => ({ p, test: routeMatcher(p) }));

  type Agg = { requests: number; s2: number; s3: number; s4: number; s5: number; durations: number[]; last: number };
  const agg = new Map<string, Agg>();
  const perMinute = new Array(minutes).fill(0);
  const now = Date.now() / 1000;
  let total = 0;

  for (const line of logs.split('\n')) {
    if (!line.includes('"handled request"')) continue;
    let e: { ts?: number; request?: { uri?: string }; status?: number; duration?: number };
    try { e = JSON.parse(line.slice(line.indexOf('{'))); } catch { continue; }
    const uri = e.request?.uri ?? '/';
    const p = uri.split('?')[0];
    const route = matchers.find((m) => m.test(p))?.p ?? '*';
    const a = agg.get(route) ?? { requests: 0, s2: 0, s3: 0, s4: 0, s5: 0, durations: [], last: 0 };
    a.requests++;
    const st = e.status ?? 0;
    if (st >= 500) a.s5++; else if (st >= 400) a.s4++; else if (st >= 300) a.s3++; else a.s2++;
    if (typeof e.duration === 'number') a.durations.push(e.duration * 1000);
    a.last = Math.max(a.last, e.ts ?? 0);
    agg.set(route, a);
    total++;
    const ago = Math.floor((now - (e.ts ?? now)) / 60);
    if (ago >= 0 && ago < minutes) perMinute[minutes - 1 - ago]++;
  }

  const pctl = (xs: number[], q: number) => {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b);
    return Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))] * 10) / 10;
  };

  return {
    minutes,
    total,
    accessLogOn: total > 0 || parsed.hasAccessLog,
    perMinute,
    routes: Object.fromEntries([...agg.entries()].map(([k, a]) => [k, {
      requests: a.requests, perHour: Math.round((a.requests / minutes) * 60),
      s2: a.s2, s3: a.s3, s4: a.s4, s5: a.s5,
      errorRate: a.requests ? Math.round((a.s5 / a.requests) * 1000) / 10 : 0,
      p50ms: pctl(a.durations, 0.5), p95ms: pctl(a.durations, 0.95),
      lastSeen: a.last ? new Date(a.last * 1000).toISOString() : null,
    }])),
  };
}

// ------------------------------------------------------------- save flow

function historyDir(host: HostRow, ref: string) {
  const dir = path.resolve(config.dataDir, 'caddy', host.id, ref.replace(/[^\w.-]/g, '_'));
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function caddyHistory(host: HostRow, ref: string) {
  const dir = historyDir(host, ref);
  return readdirSync(dir).filter((f) => f.endsWith('.Caddyfile')).sort().reverse()
    .map((f) => ({ id: f, savedAt: new Date(Number(f.split('.')[0])).toISOString() }));
}

export function caddyHistoryFile(host: HostRow, ref: string, id: string): string {
  if (!/^\d+\.Caddyfile$/.test(id)) throw new CaddyError('Bad history id');
  return readFileSync(path.join(historyDir(host, ref), id), 'utf8');
}

let saving = false;

async function upload(tg: CaddyTarget, text: string): Promise<string> {
  const name = `deckhand-caddy-${randomBytes(5).toString('hex')}`;
  const buf = Buffer.from(text, 'utf8');
  await dockerPutFile(await getTransport(tg.host), tg.ref, '/tmp', name, buf.length, Readable.from([buf]));
  return `/tmp/${name}`;
}

async function swapIn(tg: CaddyTarget, tmp: string) {
  // cp writes into the existing file, which keeps single-file bind mounts
  // (./Caddyfile:/etc/caddy/Caddyfile) working; a rename would not.
  const r = await exec(tg, ['sh', '-c', 'cat "$1" > "$2"', 'sh', tmp, tg.configPath], '0');
  if (r.code !== 0) throw new CaddyError(`Could not write ${tg.configPath}: ${r.stderr.trim()}`, 500);
}

const reload = (tg: CaddyTarget) => exec(tg, ['caddy', 'reload', '--config', tg.configPath, '--adapter', 'caddyfile']);

export async function caddySave(host: HostRow, ref: string, text: string) {
  if (typeof text !== 'string' || !text.trim()) throw new CaddyError('The Caddyfile is empty');
  if (text.length > 512 * 1024) throw new CaddyError('Caddyfile is larger than 512 KB');
  const tg = await target(host, ref);
  if (saving) throw new CaddyError('Another save is in progress', 409);
  saving = true;
  const temps: string[] = [];
  try {
    const current = await readFile(tg);
    if (current === text) return { ok: true, unchanged: true, stage: 'done', output: 'No changes.' };

    const tmp = await upload(tg, text);
    temps.push(tmp);
    const v = await exec(tg, ['caddy', 'validate', '--config', tmp, '--adapter', 'caddyfile']);
    if (v.code !== 0) {
      const out = cleanCaddyOutput(v.stderr || v.stdout.toString('utf8')).split(tmp).join('Caddyfile');
      return { ok: false, stage: 'validate', output: out };
    }

    writeFileSync(path.join(historyDir(host, ref), `${Date.now()}.Caddyfile`), current);
    pruneHistory(host, ref);

    await swapIn(tg, tmp);
    const r = await reload(tg);
    if (r.code === 0) return { ok: true, stage: 'done', output: cleanCaddyOutput(r.stderr) };

    // Caddy refused it at runtime (e.g. a port it cannot bind). Put the old file back.
    const back = await upload(tg, current);
    temps.push(back);
    await swapIn(tg, back);
    const again = await reload(tg);
    return {
      ok: false, stage: 'reload', rolledBack: true,
      output: cleanCaddyOutput(r.stderr) + (again.code === 0 ? '' : `\n\nRestoring the previous file also failed to reload: ${cleanCaddyOutput(again.stderr)}`),
    };
  } finally {
    saving = false;
    for (const f of temps) await exec(tg, ['rm', '-f', f], '0').catch(() => undefined);
  }
}

function pruneHistory(host: HostRow, ref: string, keep = 30) {
  const dir = historyDir(host, ref);
  const files = readdirSync(dir).filter((f) => f.endsWith('.Caddyfile')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) unlinkSync(path.join(dir, f));
}

/** Caddy logs JSON lines; pull out the human message and error. */
function cleanCaddyOutput(out: string): string {
  return out.split('\n').map((l) => {
    const s = l.trim();
    if (!s.startsWith('{')) return s;
    try {
      const j = JSON.parse(s) as { msg?: string; error?: string; level?: string };
      if (j.level === 'info' && !j.error) return '';
      return [j.msg, j.error].filter(Boolean).join(': ');
    } catch { return s; }
  }).filter(Boolean).join('\n').trim();
}
