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
import { DockerEngine, DockerEngineError, demux } from './engine.js';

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

  async appDetail(t, ref) {
    const engine = engineFor(t);
    const ins = await engine.json<ContainerInspect>('GET', `/containers/${encodeURIComponent(ref)}/json`);

    let stats: AppDetail['stats'];
    if (ins.State.Running) {
      try {
        const s = await engine.json<StatsResponse>(
          'GET',
          `/containers/${encodeURIComponent(ref)}/stats?stream=false`,
        );
        const cpuDelta = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage;
        const sysDelta = (s.cpu_stats.system_cpu_usage ?? 0) - (s.precpu_stats.system_cpu_usage ?? 0);
        const cores = s.cpu_stats.online_cpus ?? 1;
        const cpuPercent = sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cores * 100 : 0;
        const memUsed = (s.memory_stats.usage ?? 0) - (s.memory_stats.stats?.inactive_file ?? 0);
        stats = {
          cpuPercent: Math.round(cpuPercent * 10) / 10,
          memUsedBytes: Math.max(memUsed, 0),
          memLimitBytes: s.memory_stats.limit ?? 0,
        };
      } catch { /* stats are best-effort */ }
    }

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
