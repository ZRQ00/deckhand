import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { apps, deployments, hosts, uptime, type HostRow } from '../db/index.js';
import { seal } from '../core/crypto.js';
import { dropTransport, getTransport, testConnection } from '../services/hosts.js';
import { dockerProvider } from '../providers/docker/index.js';
import { startDeploy, startRollback } from '../services/deploys.js';
import { listRefs } from '../sources/github.js';
import { LocalTransport } from '../transports/local.js';
import { fleetSummary } from '../services/summary.js';
import { homeModel, readHomeConfigText, saveHomeConfigText } from '../services/home.js';
import { hostStats } from '../services/hoststats.js';
import { registerPostgresRoutes } from './postgres.js';
import { registerCaddyRoutes } from './caddy.js';
import { registerHermesRoutes } from './hermes.js';
import { registerHermesSessionRoutes } from './hermes-sessions.js';
import { registerHermesDbRoutes } from './hermes-db.js';
import { registerFilesRoutes } from './files.js';
import { registerOpsRoutes } from './ops.js';
import { noteIntentionalStop } from '../services/monitor.js';

import { registerPowerRoutes } from './power.js';
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function publicHost(h: HostRow) {
  return { id: h.id, kind: h.kind, name: h.name, hostname: h.hostname, port: h.port, username: h.username };
}

function mustHost(id: string): HostRow {
  const h = hosts.get(id);
  if (!h) throw Object.assign(new Error('Unknown host'), { statusCode: 404 });
  return h;
}

function tokenFrom(req: { headers: Record<string, unknown>; query: unknown }): string | undefined {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7);
  const q = req.query as Record<string, unknown> | undefined;
  return typeof q?.token === 'string' ? q.token : undefined;
}

export async function buildServer() {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });

  await app.register(websocket);
  await app.register(fastifyStatic, { root: path.join(projectRoot, 'web') });

  app.addHook('onRequest', (req, reply, done) => {
    if (!req.url.startsWith('/api') || req.url.startsWith('/api/health')) return done();
    const tok = tokenFrom(req);
    if (tok === config.token) return done();
    // The read-only token unlocks exactly one route: the fleet summary.
    const pathOnly = req.url.split('?')[0];
    if (config.readToken && tok === config.readToken && req.method === 'GET' && pathOnly === '/api/summary') {
      return done();
    }
    reply.code(401).send({ error: 'Unauthorized. Set the panel token.' });
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    reply.code(err.statusCode ?? 500).send({ error: err.message || 'Internal error' });
  });

  app.get('/api/health', async () => ({ ok: true }));

  // Read-only fleet snapshot for dashboards. DB only, safe to poll.
  app.get('/api/summary', async () => fleetSummary());

  // ------------------------------------------------------------- home page

  app.get('/api/home', async () => homeModel());

  app.get('/api/home/config', async () => readHomeConfigText());

  app.put('/api/home/config', async (req) => {
    const { yaml } = (req.body ?? {}) as { yaml?: unknown };
    if (typeof yaml !== 'string') throw Object.assign(new Error('yaml (string) is required'), { statusCode: 400 });
    if (yaml.length > 256 * 1024) throw Object.assign(new Error('Config is larger than 256 KB'), { statusCode: 400 });
    saveHomeConfigText(yaml);
    return { ok: true };
  });

  // ------------------------------------------------------------ hosts

  app.get('/api/hosts', async () => hosts.list().map(publicHost));

  app.post('/api/hosts', async (req) => {
    const b = req.body as {
      kind?: string; name?: string; hostname?: string; port?: number; username?: string; privateKey?: string;
    };
    if (!b?.name) {
      throw Object.assign(new Error('name is required'), { statusCode: 400 });
    }

    if (b.kind === 'local') {
      const t = new LocalTransport();
      const hasDocker = await dockerProvider.detect(t);
      const dockerVersion = hasDocker ? await dockerProvider.version(t) : null;
      const row = hosts.insert({
        kind: 'local',
        name: b.name,
        hostname: os.hostname(),
        port: 0,
        username: os.userInfo().username,
        private_key_enc: '',
      });
      return { ...publicHost(row), docker: dockerVersion };
    }

    if (!b.hostname || !b.username || !b.privateKey) {
      throw Object.assign(new Error('hostname, username and privateKey are required'), { statusCode: 400 });
    }
    const port = Number(b.port) || 22;

    // Validate before saving anything.
    const t = await testConnection({ hostname: b.hostname, port, username: b.username, privateKey: b.privateKey });
    const hasDocker = await dockerProvider.detect(t);
    const dockerVersion = hasDocker ? await dockerProvider.version(t) : null;
    await t.close();

    const row = hosts.insert({
      kind: 'ssh',
      name: b.name,
      hostname: b.hostname,
      port,
      username: b.username,
      private_key_enc: seal(b.privateKey),
    });
    return { ...publicHost(row), docker: dockerVersion };
  });

  app.delete('/api/hosts/:id', async (req) => {
    const { id } = req.params as { id: string };
    await dropTransport(id);
    hosts.remove(id);
    return { ok: true };
  });

  app.post('/api/hosts/:id/test', async (req) => {
    const host = mustHost((req.params as { id: string }).id);
    const t = await getTransport(host);
    const hasDocker = await dockerProvider.detect(t);
    return { ok: true, docker: hasDocker ? await dockerProvider.version(t) : null };
  });

  app.get('/api/hosts/:id/stats', async (req) => {
    const host = mustHost((req.params as { id: string }).id);
    const q = req.query as { containers?: string };
    return hostStats(host, q.containers === '1');
  });

  // ------------------------------------------------- discovery + detail

  app.get('/api/hosts/:id/apps', async (req) => {
    const host = mustHost((req.params as { id: string }).id);
    const t = await getTransport(host);
    const discovered = await dockerProvider.listApps(t);
    const linked = apps.listForHost(host.id);
    const byContainer = new Map(linked.map((a) => [a.container_name, a]));
    return discovered.map((d) => ({ ...d, linkedAppId: byContainer.get(d.ref)?.id ?? null }));
  });

  app.get('/api/hosts/:id/containers/:name', async (req) => {
    const { id, name } = req.params as { id: string; name: string };
    const host = mustHost(id);
    const t = await getTransport(host);
    return dockerProvider.appDetail(t, name);
  });

  app.post('/api/hosts/:id/containers/:name/action', async (req) => {
    const { id, name } = req.params as { id: string; name: string };
    const { action } = req.body as { action?: string };
    if (action !== 'start' && action !== 'stop' && action !== 'restart') {
      throw Object.assign(new Error('action must be start, stop or restart'), { statusCode: 400 });
    }
    const host = mustHost(id);
    const t = await getTransport(host);
    if (action !== 'start') noteIntentionalStop(host.id, name);
    await dockerProvider.action(t, name, action);
    return { ok: true };
  });

  // Live log tail over WebSocket.
  app.get('/api/hosts/:id/containers/:name/logs', { websocket: true }, (socket, req) => {
    void (async () => {
      try {
        const { id, name } = req.params as { id: string; name: string };
        const host = mustHost(id);
        const t = await getTransport(host);
        const { stream } = await dockerProvider.logs(t, name, { follow: true, tail: 300 });
        stream.on('data', (chunk: Buffer) => {
          if (socket.readyState === socket.OPEN) socket.send(chunk.toString('utf8'));
        });
        stream.on('end', () => socket.close());
        stream.on('error', () => socket.close());
        socket.on('close', () => stream.destroy());
      } catch (err) {
        if (socket.readyState === socket.OPEN) {
          socket.send(`\n[deckhand] ${(err as Error).message}\n`);
        }
        socket.close();
      }
    })();
  });

  // ------------------------------------------------------ linked apps

  app.get('/api/apps', async () => apps.list());

  app.post('/api/apps', async (req) => {
    const b = req.body as {
      hostId?: string; name?: string; containerName?: string; repoUrl?: string;
      dockerfile?: string; contextDir?: string; probeUrl?: string;
    };
    if (!b?.hostId || !b.containerName || !b.repoUrl) {
      throw Object.assign(new Error('hostId, containerName and repoUrl are required'), { statusCode: 400 });
    }
    mustHost(b.hostId);
    return apps.insert({
      host_id: b.hostId,
      name: b.name || b.containerName,
      container_name: b.containerName,
      repo_url: b.repoUrl,
      dockerfile: b.dockerfile || null,
      context_dir: b.contextDir || null,
      probe_url: b.probeUrl || null,
    });
  });

  app.delete('/api/apps/:id', async (req) => {
    apps.remove((req.params as { id: string }).id);
    return { ok: true };
  });

  app.get('/api/apps/:id/refs', async (req) => {
    const a = apps.get((req.params as { id: string }).id);
    if (!a) throw Object.assign(new Error('Unknown app'), { statusCode: 404 });
    const refs = await listRefs(a.repo_url);
    return refs ?? { branches: [], tags: [], note: 'Not a GitHub repo: type any git ref by hand.' };
  });

  app.get('/api/apps/:id/deployments', async (req) => {
    return deployments.listForApp((req.params as { id: string }).id);
  });

  app.get('/api/apps/:id/uptime', async (req) => {
    return uptime.summary((req.params as { id: string }).id);
  });

  app.post('/api/apps/:id/deploy', async (req) => {
    const { ref } = req.body as { ref?: string };
    if (!ref?.trim()) throw Object.assign(new Error('ref is required'), { statusCode: 400 });
    return startDeploy((req.params as { id: string }).id, ref.trim());
  });

  app.post('/api/apps/:id/rollback', async (req) => {
    const { deploymentId } = req.body as { deploymentId?: string };
    if (!deploymentId) throw Object.assign(new Error('deploymentId is required'), { statusCode: 400 });
    return startRollback((req.params as { id: string }).id, deploymentId);
  });

  registerPostgresRoutes(app);
  registerCaddyRoutes(app);
  registerHermesRoutes(app);
  registerHermesSessionRoutes(app);
  registerHermesDbRoutes(app);
  registerFilesRoutes(app);
  registerOpsRoutes(app);
  registerPowerRoutes(app);

  return app;
}
