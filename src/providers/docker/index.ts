import type { Transport } from '../../core/transport.js';
import { shq } from '../../core/transport.js';
import type {
  AppDetail,
  DeployImageOptions,
  DeployImageResult,
  DiscoveredApp,
  LogStream,
  RuntimeProvider,
} from '../../core/provider.js';
import { DockerEngine, DockerEngineError, demux, splitMux } from './engine.js';
import { Readable } from 'node:stream';

const OCI_SOURCE = 'org.opencontainers.image.source';
const OCI_REVISION = 'org.opencontainers.image.revision';
const COMPOSE_PROJECT = 'com.docker.compose.project';
const COMPOSE_SERVICE = 'com.docker.compose.service';

interface ContainerSummary {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Labels: Record<string, string>;
  Ports: Array<{ IP?: string; PrivatePort: number; PublicPort?: number; Type: string }>;
}

interface ContainerInspect {
  Id: string;
  Name: string;
  RestartCount: number;
  State: {
    Status: string;
    Running: boolean;
    ExitCode: number;
    StartedAt: string;
    Health?: { Status: string };
  };
  Config: {
    Image: string;
    Env?: string[];
    Cmd?: string[] | null;
    Entrypoint?: string[] | null;
    WorkingDir?: string;
    User?: string;
    Tty?: boolean;
    Labels?: Record<string, string>;
    ExposedPorts?: Record<string, unknown>;
  };
  HostConfig: Record<string, unknown> & {
    PortBindings?: Record<string, Array<{ HostIp?: string; HostPort?: string }>>;
  };
  NetworkSettings?: {
    Networks?: Record<string, { Aliases?: string[] | null }>;
  };
}

interface StatsResponse {
  cpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number; online_cpus?: number };
  precpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number };
  memory_stats: { usage?: number; limit?: number; stats?: { inactive_file?: number } };
}

/** One stats sample for a container. Docker waits ~1s internally to compute CPU deltas. */
async function containerStats(engine: DockerEngine, ref: string): Promise<AppDetail['stats']> {
  try {
    const s = await engine.json<StatsResponse>('GET', `/containers/${encodeURIComponent(ref)}/stats?stream=false`);
    const cpuDelta = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage;
    const sysDelta = (s.cpu_stats.system_cpu_usage ?? 0) - (s.precpu_stats.system_cpu_usage ?? 0);
    const cores = s.cpu_stats.online_cpus ?? 1;
    const cpuPercent = sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cores * 100 : 0;
    const memUsed = (s.memory_stats.usage ?? 0) - (s.memory_stats.stats?.inactive_file ?? 0);
    return {
      cpuPercent: Math.round(cpuPercent * 10) / 10,
      memUsedBytes: Math.max(memUsed, 0),
      memLimitBytes: s.memory_stats.limit ?? 0,
    };
  } catch {
    return undefined; // stats are best-effort
  }
}

/** The official caddy image sets CADDY_VERSION. */
export function isCaddy(image: string, env: string[] | Record<string, string> | undefined): boolean {
  const keys = Array.isArray(env) ? env.map((e) => e.split('=')[0]) : Object.keys(env ?? {});
  return keys.includes('CADDY_VERSION') || /(^|\/)caddy(:|$|@)/i.test(image);
}

/** Official postgres images (and derivatives like pgvector, postgis) set PG_MAJOR. */
export function isPostgres(image: string, env: string[] | Record<string, string> | undefined): boolean {
  const keys = Array.isArray(env) ? env.map((e) => e.split('=')[0]) : Object.keys(env ?? {});
  return keys.includes('PG_MAJOR') || /(^|\/)(postgres|pgvector|postgis|timescaledb)/i.test(image);
}

const engines = new WeakMap<Transport, DockerEngine>();

function engineFor(t: Transport): DockerEngine {
  let e = engines.get(t);
  if (!e) {
    e = new DockerEngine(t);
    engines.set(t, e);
  }
  return e;
}

function formatPorts(ports: ContainerSummary['Ports']): string[] {
  const seen = new Set<string>();
  for (const p of ports ?? []) {
    const s = p.PublicPort
      ? `${p.PublicPort}->${p.PrivatePort}/${p.Type}`
      : `${p.PrivatePort}/${p.Type}`;
    seen.add(s);
  }
  return [...seen].sort();
}

function buildInfo(labels: Record<string, string> | undefined) {
  const source = labels?.[OCI_SOURCE];
  const revision = labels?.[OCI_REVISION];
  return source || revision ? { source, revision } : undefined;
}

/**
 * Recreate body: everything from the old container's inspect that defines
 * how it runs, with only the image swapped. HostConfig is carried over
 * wholesale (ports, mounts, restart policy, network mode, resources).
 * Network aliases are preserved so compose service DNS keeps working,
 * minus the auto-generated short-id alias.
 */
function cloneCreateBody(ins: ContainerInspect, image: string) {
  const shortId = ins.Id.slice(0, 12);
  const endpoints: Record<string, { Aliases?: string[] }> = {};
  for (const [netName, ep] of Object.entries(ins.NetworkSettings?.Networks ?? {})) {
    const aliases = (ep.Aliases ?? []).filter((a) => a && a !== shortId);
    endpoints[netName] = aliases.length ? { Aliases: aliases } : {};
  }
  const hostConfig = { ...ins.HostConfig };
  delete (hostConfig as Record<string, unknown>).ContainerIDFile;

  return {
    Image: image,
    Env: ins.Config.Env ?? [],
    Cmd: ins.Config.Cmd ?? undefined,
    Entrypoint: ins.Config.Entrypoint ?? undefined,
    WorkingDir: ins.Config.WorkingDir || undefined,
    User: ins.Config.User || undefined,
    Labels: { ...(ins.Config.Labels ?? {}), 'deckhand.managed': 'true' },
    ExposedPorts: ins.Config.ExposedPorts ?? undefined,
    HostConfig: hostConfig,
    NetworkingConfig: Object.keys(endpoints).length ? { EndpointsConfig: endpoints } : undefined,
  };
}

async function waitHealthy(
  t: Transport,
  engine: DockerEngine,
  name: string,
  opts: DeployImageOptions,
): Promise<void> {
  const timeoutMs = opts.healthTimeoutMs ?? 90_000;
  const deadline = Date.now() + timeoutMs;
  let consecutiveRunning = 0;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2_000));
    const ins = await engine.json<ContainerInspect>('GET', `/containers/${encodeURIComponent(name)}/json`);

    if (!ins.State.Running) {
      throw new Error(`Container exited during startup (exit code ${ins.State.ExitCode}).`);
    }

    const health = ins.State.Health?.Status;
    if (health === 'unhealthy') {
      throw new Error('Container reported unhealthy.');
    }
    if (health === 'starting') {
      continue;
    }
    if (health === 'healthy' || health === undefined) {
      consecutiveRunning += 1;
      // Without a HEALTHCHECK we require the container to survive a few
      // consecutive checks so instant crash loops are caught.
      const enough = health === 'healthy' ? 1 : 3;
      if (consecutiveRunning < enough) continue;

      if (opts.probeUrl) {
        const res = await t.exec(
          `curl -sS -o /dev/null -w '%{http_code}' --max-time 5 ${shq(opts.probeUrl)}`,
          { timeoutMs: 10_000 },
        );
        const code = Number(res.stdout.trim());
        if (res.code !== 0 || !(code >= 200 && code < 400)) {
          consecutiveRunning = 0;
          continue;
        }
      }
      return;
    }
  }
  throw new Error(`Health check did not pass within ${Math.round(timeoutMs / 1000)}s.`);
}

export const dockerProvider: RuntimeProvider = {
  id: 'docker',

  async detect(t) {
    try {
      await engineFor(t).json('GET', '/_ping');
      return true;
    } catch {
      return false;
    }
  },

  async version(t) {
    const v = await engineFor(t).json<{ Version: string }>('GET', '/version');
    return v.Version;
  },

  async listApps(t) {
    const containers = await engineFor(t).json<ContainerSummary[]>('GET', '/containers/json?all=true');
    return containers
      .map((c): DiscoveredApp => {
        const containerName = (c.Names?.[0] ?? c.Id).replace(/^\//, '');
        return {
          provider: 'docker',
          name: c.Labels?.[COMPOSE_SERVICE] || containerName,
          group: c.Labels?.[COMPOSE_PROJECT],
          ref: containerName,
          id: c.Id.slice(0, 12),
          image: c.Image,
          state: c.State,
          status: c.Status,
          ports: formatPorts(c.Ports),
          build: buildInfo(c.Labels),
          labels: c.Labels ?? {},
        };
      })
      .sort((a, b) => (a.group ?? '').localeCompare(b.group ?? '') || a.name.localeCompare(b.name));
  },

  async statsMany(t, refs) {
    // SSH servers cap channels per connection (OpenSSH MaxSessions defaults to 10),
    // so sample a few containers at a time rather than all at once.
    const engine = engineFor(t);
    const out: Record<string, NonNullable<AppDetail['stats']>> = {};
    const queue = [...refs];
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
        const st = await containerStats(engine, ref);
        if (st) out[ref] = st;
      }
    });
    await Promise.all(workers);
    return out;
  },

  async appDetail(t, ref) {
    const engine = engineFor(t);
    const ins = await engine.json<ContainerInspect>('GET', `/containers/${encodeURIComponent(ref)}/json`);

    const stats = ins.State.Running ? await containerStats(engine, ref) : undefined;

    const ports: string[] = [];
    for (const [containerPort, bindings] of Object.entries(ins.HostConfig.PortBindings ?? {})) {
      for (const b of bindings ?? []) {
        ports.push(`${b.HostIp && b.HostIp !== '0.0.0.0' ? b.HostIp + ':' : ''}${b.HostPort}->${containerPort}`);
      }
    }

    return {
      name: ins.Name.replace(/^\//, ''),
      id: ins.Id.slice(0, 12),
      image: ins.Config.Image,
      state: ins.State.Status,
      startedAt: ins.State.Running ? ins.State.StartedAt : undefined,
      engine: isPostgres(ins.Config.Image, ins.Config.Env) ? 'postgres' : isCaddy(ins.Config.Image, ins.Config.Env) ? 'caddy' : undefined,
      health: ins.State.Health?.Status,
      restartCount: ins.RestartCount,
      ports: ports.sort(),
      build: buildInfo(ins.Config.Labels),
      stats,
    };
  },

  async logs(t, ref, opts = {}) {
    const engine = engineFor(t);
    const ins = await engine.json<ContainerInspect>('GET', `/containers/${encodeURIComponent(ref)}/json`);
    const q = new URLSearchParams({
      stdout: '1',
      stderr: '1',
      follow: opts.follow ? '1' : '0',
      tail: String(opts.tail ?? 300),
    });
    const raw = await engine.stream('GET', `/containers/${encodeURIComponent(ref)}/logs?${q}`);
    const tty = Boolean(ins.Config.Tty);
    return { stream: tty ? raw : raw.pipe(demux()), tty } satisfies LogStream;
  },

  async action(t, ref, action) {
    const engine = engineFor(t);
    const path = `/containers/${encodeURIComponent(ref)}/${action}` + (action === 'stop' ? '?t=15' : '');
    try {
      await engine.json('POST', path);
    } catch (e) {
      // 304 means "already in that state"; treat as success.
      if (e instanceof DockerEngineError && e.status === 304) return;
      throw e;
    }
  },

  async deployImage(t, ref, image, opts = {}): Promise<DeployImageResult> {
    const engine = engineFor(t);
    const ins = await engine.json<ContainerInspect>('GET', `/containers/${encodeURIComponent(ref)}/json`);
    const name = ins.Name.replace(/^\//, '');
    const prevName = `${name}.deckhand-prev`;
    const previousImage = ins.Config.Image;
    const body = cloneCreateBody(ins, image);

    // Clear any leftover from an interrupted deploy.
    try {
      await engine.json('DELETE', `/containers/${encodeURIComponent(prevName)}?force=true`);
    } catch { /* none existed */ }

    // Step aside: stop and rename the current container so its name frees up
    // but its config and filesystem stay intact for rollback.
    await this.action(t, name, 'stop');
    await engine.json('POST', `/containers/${encodeURIComponent(name)}/rename?name=${encodeURIComponent(prevName)}`);

    let createdId: string | undefined;
    try {
      const created = await engine.json<{ Id: string }>(
        'POST',
        `/containers/create?name=${encodeURIComponent(name)}`,
        body,
      );
      createdId = created.Id;
      await engine.json('POST', `/containers/${encodeURIComponent(createdId)}/start`);
      await waitHealthy(t, engine, name, opts);
    } catch (err) {
      // Restore the previous container exactly as it was.
      if (createdId) {
        try { await engine.json('DELETE', `/containers/${createdId}?force=true`); } catch { /* best effort */ }
      }
      await engine.json('POST', `/containers/${encodeURIComponent(prevName)}/rename?name=${encodeURIComponent(name)}`);
      try { await engine.json('POST', `/containers/${encodeURIComponent(name)}/start`); } catch { /* it may have been stopped */ }
      throw err instanceof Error ? err : new Error(String(err));
    }

    // Success: the old container goes away, the old image stays for rollback.
    try {
      await engine.json('DELETE', `/containers/${encodeURIComponent(prevName)}?force=true`);
    } catch { /* best effort */ }

    return { previousImage };
  },
};


// ------------------------------------------------------------ exec + files
// Used by engine-specific tools (the Postgres panel) to run a command inside
// a container through the Docker API. Arguments are passed as an argv array,
// never through a shell, so values cannot be interpreted as shell syntax.

export interface ExecOptions {
  env?: string[];
  user?: string;
  /** Stop buffering stdout after this many bytes (default 16 MB). */
  maxStdoutBytes?: number;
  /** Stream stdout here instead of buffering it (backups). */
  onStdout?: (chunk: Buffer) => void;
}

export interface ExecResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  truncated: boolean;
}

export async function dockerExec(t: Transport, ref: string, cmd: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const engine = engineFor(t);
  const created = await engine.json<{ Id: string }>('POST', `/containers/${encodeURIComponent(ref)}/exec`, {
    Cmd: cmd,
    AttachStdout: true,
    AttachStderr: true,
    AttachStdin: false,
    Tty: false,
    Env: opts.env ?? [],
    ...(opts.user ? { User: opts.user } : {}),
  });
  const stream = await engine.stream('POST', `/exec/${created.Id}/start`, { Detach: false, Tty: false });

  const max = opts.maxStdoutBytes ?? 16 * 1024 * 1024;
  const out: Buffer[] = [];
  let outBytes = 0;
  let truncated = false;
  const err: Buffer[] = [];
  let errBytes = 0;

  const feed = splitMux(
    (b) => {
      if (opts.onStdout) return opts.onStdout(b);
      if (outBytes >= max) { truncated = true; return; }
      const room = max - outBytes;
      out.push(b.length > room ? b.subarray(0, room) : b);
      outBytes += Math.min(b.length, room);
      if (b.length > room) truncated = true;
    },
    (b) => {
      if (errBytes < 256 * 1024) { err.push(b); errBytes += b.length; }
    },
  );
  for await (const chunk of stream) feed(chunk as Buffer);

  const info = await engine.json<{ ExitCode: number | null }>('GET', `/exec/${created.Id}/json`);
  return { code: info.ExitCode ?? -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), truncated };
}

export async function dockerInspectEnv(t: Transport, ref: string): Promise<{
  image: string; env: Record<string, string>; running: boolean; cmd: string[]; labels: Record<string, string>;
}> {
  const ins = await engineFor(t).json<ContainerInspect>('GET', `/containers/${encodeURIComponent(ref)}/json`);
  const env: Record<string, string> = {};
  for (const kv of ins.Config.Env ?? []) {
    const i = kv.indexOf('=');
    if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return {
    image: ins.Config.Image, env, running: ins.State.Running,
    cmd: [...(ins.Config.Entrypoint ?? []), ...(ins.Config.Cmd ?? [])],
    labels: ins.Config.Labels ?? {},
  };
}

/** Minimal single-file tar stream: header, file bytes, padding, end blocks. */
function tarOneFile(name: string, size: number, body: Readable): Readable {
  const header = Buffer.alloc(512);
  const put = (str: string, off: number, len: number) => header.write(str.slice(0, len), off, 'ascii');
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, '0') + '\0';
  put(name, 0, 100);
  put(oct(0o644, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(Math.floor(Date.now() / 1000), 12), 136, 12);
  header.fill(' ', 148, 156); // checksum field counts as spaces while summing
  put('0', 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const b of header) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  const pad = (512 - (size % 512)) % 512;

  return Readable.from((async function* () {
    yield header;
    for await (const chunk of body) yield chunk as Buffer;
    if (pad) yield Buffer.alloc(pad);
    yield Buffer.alloc(1024);
  })());
}

/** Copy a file into a container directory via the archive API. */
export async function dockerPutFile(t: Transport, ref: string, dir: string, name: string, size: number, body: Readable): Promise<void> {
  if (!/^[\w.-]+$/.test(name)) throw new Error('bad file name');
  await engineFor(t).putArchive(ref, dir, tarOneFile(name, size, body));
}


/** Container logs (stdout + stderr merged) since N seconds ago, capped in size. */
export async function dockerLogsSince(t: Transport, ref: string, sinceSeconds: number, maxBytes = 32 * 1024 * 1024): Promise<string> {
  const engine = engineFor(t);
  const ins = await engine.json<ContainerInspect>('GET', `/containers/${encodeURIComponent(ref)}/json`);
  const q = new URLSearchParams({ stdout: '1', stderr: '1', since: String(Math.floor(Date.now() / 1000 - sinceSeconds)) });
  const raw = await engine.stream('GET', `/containers/${encodeURIComponent(ref)}/logs?${q}`);
  const parts: Buffer[] = [];
  let bytes = 0;
  const take = (b: Buffer) => { if (bytes < maxBytes) { parts.push(b); bytes += b.length; } };
  if (ins.Config.Tty) {
    for await (const c of raw) take(c as Buffer);
  } else {
    const feed = splitMux(take, take);
    for await (const c of raw) feed(c as Buffer);
  }
  return Buffer.concat(parts).toString('utf8');
}

// ---------------------------------------------------------------- storage

export interface DockerDf {
  LayersSize?: number;
  Images?: Array<{ Id: string; RepoTags: string[] | null; Size: number; SharedSize: number; Containers: number; Created: number; Labels?: Record<string, string> | null }>;
  Containers?: Array<{ Id: string; Names: string[]; Image: string; State: string; Status: string; SizeRw?: number; Labels?: Record<string, string> }>;
  Volumes?: Array<{ Name: string; Mountpoint: string; Labels?: Record<string, string> | null; UsageData?: { Size: number; RefCount: number } | null; CreatedAt?: string }>;
  BuildCache?: Array<{ ID: string; Size: number; InUse: boolean; Shared: boolean; LastUsedAt?: string; Type?: string }>;
}

export function dockerSystemDf(t: Transport): Promise<DockerDf> {
  return engineFor(t).json<DockerDf>('GET', '/system/df');
}

export function dockerInfo(t: Transport): Promise<{ DockerRootDir: string; ServerVersion: string }> {
  return engineFor(t).json('GET', '/info');
}

export async function dockerRemoveImage(t: Transport, id: string): Promise<void> {
  await engineFor(t).json('DELETE', `/images/${encodeURIComponent(id)}`);
}

export async function dockerRemoveContainer(t: Transport, id: string): Promise<void> {
  await engineFor(t).json('DELETE', `/containers/${encodeURIComponent(id)}`);
}

export async function dockerRemoveVolume(t: Transport, name: string): Promise<void> {
  await engineFor(t).json('DELETE', `/volumes/${encodeURIComponent(name)}`);
}

export async function dockerPruneImages(t: Transport, danglingOnly: boolean): Promise<{ reclaimed: number; deleted: number }> {
  const filters = encodeURIComponent(JSON.stringify({ dangling: [String(danglingOnly)] }));
  const r = await engineFor(t).json<{ ImagesDeleted: unknown[] | null; SpaceReclaimed: number }>('POST', `/images/prune?filters=${filters}`);
  return { reclaimed: r?.SpaceReclaimed ?? 0, deleted: r?.ImagesDeleted?.length ?? 0 };
}

export async function dockerPruneBuildCache(t: Transport): Promise<{ reclaimed: number }> {
  const r = await engineFor(t).json<{ SpaceReclaimed: number }>('POST', '/build/prune?all=1');
  return { reclaimed: r?.SpaceReclaimed ?? 0 };
}

// ---------------------------------------------------------------- events

export interface DockerEvent {
  Type: string;
  Action: string;
  Actor: { ID: string; Attributes: Record<string, string> };
  time: number;
  timeNano?: number;
}

/**
 * Follow docker's container event stream (die, kill, start, oom,
 * health_status…). Resolves when the stream ends or fails; the caller
 * reconnects.
 */
export async function dockerFollowEvents(t: Transport, onEvent: (e: DockerEvent) => void, signal?: { closed: boolean }): Promise<void> {
  const filters = encodeURIComponent(JSON.stringify({ type: ['container'] }));
  const stream = await engineFor(t).stream('GET', `/events?filters=${filters}&since=${Math.floor(Date.now() / 1000)}`);
  let buf = '';
  for await (const chunk of stream) {
    if (signal?.closed) { stream.destroy(); return; }
    buf += (chunk as Buffer).toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try { onEvent(JSON.parse(line) as DockerEvent); } catch { /* skip partial */ }
    }
  }
}
