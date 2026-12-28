import type { HostRow } from '../db/index.js';
import type { AppDetail } from '../core/provider.js';
import { dockerProvider } from '../providers/docker/index.js';
import { getTransport } from './hosts.js';
import { discover } from './summary.js';
import { hostSystemStats } from './home.js';

/**
 * Live numbers for the hosts list and the manifest: host CPU / memory / disk,
 * running counts, and per-container CPU and memory. Container stats cost
 * about a second each inside docker, so they are cached per host and
 * refreshed at most every CONTAINER_TTL_MS however many tabs are open.
 */

const CONTAINER_TTL_MS = 8_000;
type Stats = NonNullable<AppDetail['stats']>;
const cache = new Map<string, { at: number; value: Record<string, Stats>; pending?: Promise<Record<string, Stats>> }>();

async function containerStats(host: HostRow, refs: string[]): Promise<Record<string, Stats>> {
  const hit = cache.get(host.id);
  if (hit && Date.now() - hit.at < CONTAINER_TTL_MS) return hit.value;
  if (hit?.pending) return hit.pending;
  const pending = getTransport(host).then((t) => dockerProvider.statsMany(t, refs));
  cache.set(host.id, { at: hit?.at ?? 0, value: hit?.value ?? {}, pending });
  try {
    const value = await pending;
    cache.set(host.id, { at: Date.now(), value });
    return value;
  } catch {
    cache.set(host.id, { at: Date.now(), value: hit?.value ?? {} });
    return hit?.value ?? {};
  }
}

export async function hostStats(host: HostRow, withContainers: boolean) {
  const [{ apps, ok }, system] = await Promise.all([discover(host), hostSystemStats(host)]);
  const running = apps.filter((a) => a.state === 'running');
  const containers = withContainers ? await containerStats(host, running.map((a) => a.ref)) : undefined;
  return {
    reachable: ok,
    running: running.length,
    total: apps.length,
    unhealthy: apps.filter((a) => /\(unhealthy\)/i.test(a.status)).length,
    system,
    containers,
  };
}
