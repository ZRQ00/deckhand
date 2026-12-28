import type { FastifyInstance } from 'fastify';
import { hosts, type HostRow } from '../db/index.js';
import { closeWhenSignedOut } from '../services/auth.js';
import { ServiceError, allServices, checkRef, serviceAction, serviceLogs, servicesOverview, setWatched } from '../services/systemd.js';

type P = { id: string; scope: string; unit: string };

function mustHost(id: string): HostRow {
  const h = hosts.get(id);
  if (!h) throw Object.assign(new Error('Unknown host'), { statusCode: 404 });
  return h;
}

/** systemd services: status, logs, start/stop/restart. */
export function registerServicesRoutes(app: FastifyInstance) {
  app.get('/api/hosts/:id/services', async (req) => servicesOverview(mustHost((req.params as P).id)));
  app.get('/api/hosts/:id/services/all', async (req) => allServices(mustHost((req.params as P).id)));

  app.put('/api/hosts/:id/services/watched', async (req) => {
    return setWatched(mustHost((req.params as P).id), (req.body as { units?: unknown })?.units);
  });

  app.post('/api/hosts/:id/services/:scope/:unit/action', async (req, reply) => {
    const { id, scope, unit } = req.params as P;
    try {
      return await serviceAction(mustHost(id), checkRef(scope, unit), (req.body as { action?: unknown })?.action);
    } catch (e) {
      if (e instanceof ServiceError && e.needsSudo) return reply.code(403).send({ error: e.message, needsSudo: true });
      throw e;
    }
  });

  app.get('/api/hosts/:id/services/:scope/:unit/logs', { websocket: true }, (socket, req) => {
    closeWhenSignedOut(socket, req.sessionId);
    void (async () => {
      try {
        const { id, scope, unit } = req.params as P;
        const stream = await serviceLogs(mustHost(id), checkRef(scope, unit)) as NodeJS.ReadableStream & { destroy(): void };
        if (socket.readyState !== socket.OPEN) { stream.destroy(); return; }
        socket.on('close', () => stream.destroy());
        stream.on('data', (chunk: Buffer) => { if (socket.readyState === socket.OPEN) socket.send(chunk.toString('utf8')); });
        stream.on('end', () => socket.close());
        stream.on('error', () => socket.close());
      } catch (err) {
        if (socket.readyState === socket.OPEN) socket.send(`\n[deckhand] ${(err as Error).message}\n`);
        socket.close();
      }
    })();
  });
}
