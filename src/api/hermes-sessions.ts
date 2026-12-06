import type { FastifyInstance } from 'fastify';

const HERMES_ROOT = (process.env.HERMES_API_URL ?? 'http://127.0.0.1:8642/v1').replace(/\/+$/, '').replace(/\/v1$/, '');
const HERMES_KEY = process.env.HERMES_API_KEY?.trim() || undefined;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/;

function bad(message: string, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

async function hermesCall(method: 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<void> {
  if (!HERMES_KEY) throw bad('HERMES_API_KEY is not set on the server', 503);
  let r: Response;
  try {
    r = await fetch(`${HERMES_ROOT}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${HERMES_KEY}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw bad(`Hermes is unreachable: ${(e as Error).message}`, 502);
  }
  if (!r.ok) {
    const b = (await r.json().catch(() => ({}))) as { error?: unknown };
    const e = b.error;
    const msg = typeof e === 'string'
      ? e
      : e && typeof (e as { message?: unknown }).message === 'string'
        ? (e as { message: string }).message
        : `Hermes returned ${r.status}`;
    throw bad(msg, r.status === 404 ? 404 : r.status === 409 ? 409 : 502);
  }
}

function mustId(id: string): string {
  if (!SESSION_ID.test(id)) throw bad('Invalid session id');
  return encodeURIComponent(id);
}

/** Rename and delete Hermes sessions. Protected by the panel token like every /api route. */
export function registerHermesSessionRoutes(app: FastifyInstance) {
  app.patch('/api/hermes/sessions/:id', async (req) => {
    const id = mustId((req.params as { id: string }).id);
    const title = (req.body as { title?: unknown } | undefined)?.title;
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 200) {
      throw bad('title (1 to 200 characters) is required');
    }
    await hermesCall('PATCH', `/api/sessions/${id}`, { title: title.trim() });
    return { ok: true };
  });

  app.delete('/api/hermes/sessions/:id', async (req) => {
    const id = mustId((req.params as { id: string }).id);
    await hermesCall('DELETE', `/api/sessions/${id}`);
    return { ok: true };
  });
}
