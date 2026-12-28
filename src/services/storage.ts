import type { HostRow } from '../db/index.js';
import { shq } from '../core/transport.js';
import {
  dockerInfo, dockerPruneBuildCache, dockerPruneImages, dockerRemoveContainer, dockerRemoveImage,
  dockerRemoveVolume, dockerSystemDf, type DockerDf,
} from '../providers/docker/index.js';
import { getTransport } from './hosts.js';

/**
 * Where the disk went, from Docker's own accounting (/system/df) plus a
 * folder scan on the host for everything Docker does not know about.
 *
 * Cleanup is deliberately conservative:
 *  - "unused images" never touches images a container uses, and keeps the
 *    newest KEEP_BUILDS deckhand builds per app so rollbacks stay instant
 *  - volumes are only ever deleted one at a time, by name, never in bulk
 */

const KEEP_BUILDS = 3;
const DF_TTL_MS = 30_000;
const dfCache = new Map<string, { at: number; df: DockerDf; root: string }>();

class StorageError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}

async function load(host: HostRow, fresh = false) {
  const hit = dfCache.get(host.id);
  if (!fresh && hit && Date.now() - hit.at < DF_TTL_MS) return hit;
  const t = await getTransport(host);
  const [df, info] = await Promise.all([dockerSystemDf(t), dockerInfo(t)]);
  const v = { at: Date.now(), df, root: info.DockerRootDir };
  dfCache.set(host.id, v);
  return v;
}

async function dfPath(host: HostRow, p: string) {
  const t = await getTransport(host);
  const r = await t.exec(`df -kP -- ${shq(p)} 2>/dev/null | tail -1`, { timeoutMs: 10_000 });
  const f = r.stdout.trim().split(/\s+/);
  const total = Number(f[1]) * 1024;
  const free = Number(f[3]) * 1024;
  if (!Number.isFinite(total) || total <= 0) return null;
  return { mount: f[5] ?? p, totalBytes: total, freeBytes: free };
}

export async function storageSummary(host: HostRow, fresh = false) {
  const { df, root } = await load(host, fresh);
  const images = (df.Images ?? []).map((i) => {
    const tags = (i.RepoTags ?? []).filter((x) => x !== '<none>:<none>');
    return {
      id: i.Id, tags, size: i.Size, shared: i.SharedSize > 0 ? i.SharedSize : 0,
      unique: Math.max(0, i.Size - Math.max(0, i.SharedSize)),
      containers: i.Containers, created: new Date(i.Created * 1000).toISOString(),
      dangling: tags.length === 0,
      deckhandApp: tags.find((t) => t.startsWith('deckhand/'))?.split(':')[0].slice('deckhand/'.length) ?? null,
      keep: false,
    };
  });

  // Keep the newest few deckhand builds per app (rollback targets).
  const byApp = new Map<string, typeof images>();
  for (const i of images) if (i.deckhandApp) byApp.set(i.deckhandApp, [...(byApp.get(i.deckhandApp) ?? []), i]);
  for (const list of byApp.values()) {
    list.sort((a, b) => b.created.localeCompare(a.created)).slice(0, KEEP_BUILDS).forEach((i) => { i.keep = true; });
  }

  const unusedImages = images.filter((i) => i.containers === 0 && !i.keep);
  const stopped = (df.Containers ?? []).filter((c) => c.State !== 'running').map((c) => ({
    id: c.Id, name: (c.Names?.[0] ?? c.Id).replace(/^\//, ''), image: c.Image, state: c.State,
    status: c.Status, size: c.SizeRw ?? 0, project: c.Labels?.['com.docker.compose.project'] ?? null,
  }));
  const volumes = (df.Volumes ?? []).map((v) => ({
    name: v.Name, size: v.UsageData?.Size ?? -1, refCount: v.UsageData?.RefCount ?? -1,
    project: v.Labels?.['com.docker.compose.project'] ?? null, createdAt: v.CreatedAt ?? null,
  })).sort((a, b) => b.size - a.size);
  const cache = df.BuildCache ?? [];
  const sum = (xs: number[]) => xs.reduce((a, b) => a + Math.max(0, b), 0);

  return {
    dockerRoot: root,
    dockerDisk: await dfPath(host, root),
    totals: {
      images: { bytes: df.LayersSize ?? sum(images.map((i) => i.unique)), count: images.length },
      containers: { bytes: sum((df.Containers ?? []).map((c) => c.SizeRw ?? 0)), count: (df.Containers ?? []).length },
      volumes: { bytes: sum(volumes.map((v) => v.size)), count: volumes.length },
      buildCache: { bytes: sum(cache.map((c) => c.Size)), count: cache.length },
    },
    reclaimable: {
      danglingImages: { bytes: sum(images.filter((i) => i.dangling && i.containers === 0).map((i) => i.unique)), count: images.filter((i) => i.dangling && i.containers === 0).length },
      unusedImages: { bytes: sum(unusedImages.map((i) => i.unique)), count: unusedImages.length },
      buildCache: { bytes: sum(cache.filter((c) => !c.InUse).map((c) => c.Size)), count: cache.filter((c) => !c.InUse).length },
      stoppedContainers: { bytes: sum(stopped.map((c) => c.size)), count: stopped.length },
      unusedVolumes: { bytes: sum(volumes.filter((v) => v.refCount === 0).map((v) => v.size)), count: volumes.filter((v) => v.refCount === 0).length },
    },
    keepBuilds: KEEP_BUILDS,
    images: images.sort((a, b) => b.unique - a.unique),
    stopped,
    volumes,
  };
}

export async function storagePrune(host: HostRow, targetKind: string) {
  const t = await getTransport(host);
  let reclaimed = 0;
  let removed = 0;
  const failed: string[] = [];

  if (targetKind === 'dangling-images') {
    const r = await dockerPruneImages(t, true);
    reclaimed = r.reclaimed; removed = r.deleted;
  } else if (targetKind === 'unused-images') {
    // Image by image so recent deckhand builds survive.
    const s = await storageSummary(host, true);
    for (const i of s.images.filter((x) => x.containers === 0 && !x.keep)) {
      try { await dockerRemoveImage(t, i.id); reclaimed += i.unique; removed++; } catch (e) { failed.push(`${i.tags[0] ?? i.id.slice(7, 19)}: ${(e as Error).message}`); }
    }
  } else if (targetKind === 'build-cache') {
    reclaimed = (await dockerPruneBuildCache(t)).reclaimed;
  } else if (targetKind === 'stopped-containers') {
    const s = await storageSummary(host, true);
    for (const c of s.stopped) {
      try { await dockerRemoveContainer(t, c.id); reclaimed += c.size; removed++; } catch (e) { failed.push(`${c.name}: ${(e as Error).message}`); }
    }
  } else {
    throw new StorageError('Unknown cleanup target');
  }
  dfCache.delete(host.id);
  return { reclaimed, removed, failed };
}

export async function storageRemove(host: HostRow, kind: string, idOrName: string, confirm?: string) {
  const t = await getTransport(host);
  if (kind === 'image') await dockerRemoveImage(t, idOrName);
  else if (kind === 'container') await dockerRemoveContainer(t, idOrName);
  else if (kind === 'volume') {
    if (confirm !== idOrName) throw new StorageError('Type the volume name to confirm');
    await dockerRemoveVolume(t, idOrName);
  } else throw new StorageError('Unknown kind');
  dfCache.delete(host.id);
  return { ok: true };
}

/** Biggest folders one level under a path on the host, as the user deckhand runs as. */
export async function storageFolders(host: HostRow, p: string) {
  if (!p.startsWith('/') || p.includes('\0') || /(^|\/)\.\.(\/|$)/.test(p)) throw new StorageError('Path must be absolute');
  const t = await getTransport(host);
  const r = await t.exec(`du -x -k -d 1 -- ${shq(p)} 2>/dev/null; echo "__du_exit=$?"`, { timeoutMs: 180_000 });
  const exit = Number(/__du_exit=(\d+)/.exec(r.stdout)?.[1] ?? 1);
  const rows = r.stdout.split('\n').filter((l) => l && !l.startsWith('__du_exit=')).map((l) => {
    const i = l.indexOf('\t');
    return { bytes: Number(l.slice(0, i)) * 1024, path: l.slice(i + 1) };
  }).sort((a, b) => b.bytes - a.bytes).slice(0, 41);
  const self = rows.find((x) => x.path === p.replace(/\/+$/, '') || (p === '/' && x.path === '/'));
  return {
    path: p,
    total: self?.bytes ?? null,
    children: rows.filter((x) => x !== self),
    partial: exit !== 0, // du exits non-zero when some folders were unreadable
  };
}
