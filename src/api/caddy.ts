import type { FastifyInstance } from 'fastify';
import { hosts, type HostRow } from '../db/index.js';
import { caddyHistory, caddyHistoryFile, caddyOverview, caddySave, caddyTraffic } from '../services/caddy.js';

type P = { id: string; name: string };

function mustHost(id: string): HostRow {
  const h = hosts.get(id);
  if (!h) throw Object.assign(new Error('Unknown host'), { statusCode: 404 });
  return h;
}

/** Routes under /api/hosts/:id/containers/:name/caddy for Caddy containers. */
export function registerCaddyRoutes(app: FastifyInstance) {
  const base = '/api/hosts/:id/containers/:name/caddy';

  app.get(base, async (req) => {
    const { id, name } = req.params as P;
    return caddyOverview(mustHost(id), name);
  });

  app.get(`${base}/traffic`, async (req) => {
    const { id, name } = req.params as P;
    const m = Number((req.query as { minutes?: string }).minutes) || 60;
    return caddyTraffic(mustHost(id), name, Math.min(Math.max(m, 5), 24 * 60));
  });

  app.put(base, async (req) => {
    const { id, name } = req.params as P;
    const b = req.body as { caddyfile?: unknown };
    if (typeof b?.caddyfile !== 'string') throw Object.assign(new Error('caddyfile (string) is required'), { statusCode: 400 });
    return caddySave(mustHost(id), name, b.caddyfile);
  });

  app.get(`${base}/history`, async (req) => {
    const { id, name } = req.params as P;
    return caddyHistory(mustHost(id), name);
  });

  app.get(`${base}/history/:hid`, async (req) => {
    const { id, name, hid } = req.params as P & { hid: string };
    return { caddyfile: caddyHistoryFile(mustHost(id), name, hid) };
  });
}
