import type { FastifyInstance } from 'fastify';
import { Readable } from 'node:stream';

const HERMES_URL = (process.env.HERMES_API_URL ?? 'http://127.0.0.1:8642/v1').replace(/\/+$/, '');
/** Session endpoints live at the server root (/api/sessions), next to /v1. */
const HERMES_ROOT = HERMES_URL.replace(/\/v1$/, '');
const HERMES_KEY = process.env.HERMES_API_KEY?.trim() || undefined;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/;

type Msg = { role: 'user' | 'assistant'; content: string };
type Row = Record<string, unknown>;

function bad(message: string, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function needKey(): string {
  if (!HERMES_KEY) throw bad('HERMES_API_KEY is not set on the server', 503);
  return HERMES_KEY;
}

function errorText(body: unknown, status: number): string {
  const e = (body as { error?: unknown })?.error;
  if (typeof e === 'string') return e;
  if (e && typeof (e as { message?: unknown }).message === 'string') return (e as { message: string }).message;
  return `Hermes returned ${status}`;
}

async function hermesGet(path: string): Promise<Row> {
  let r: Response;
  try {
    r = await fetch(`${HERMES_ROOT}${path}`, {
      headers: { Authorization: `Bearer ${needKey()}` },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw bad(`Hermes is unreachable: ${(e as Error).message}`, 502);
  }
  const body = (await r.json().catch(() => ({}))) as Row;
  if (!r.ok) throw bad(errorText(body, r.status), r.status === 404 ? 404 : 502);
  return body;
}

/** Keep only plain user/assistant turns, cap history and size. */
function cleanMessages(input: unknown): Msg[] {
  if (!Array.isArray(input)) throw bad('messages (array) is required');
  const out: Msg[] = [];
  for (const m of input.slice(-60)) {
    const role = (m as { role?: unknown })?.role;
    const content = (m as { content?: unknown })?.content;
    if ((role === 'user' || role === 'assistant') && typeof content === 'string' && content.trim()) {
      out.push({ role, content: content.slice(0, 32_000) });
    }
  }
  if (!out.length || out[out.length - 1].role !== 'user') throw bad('The last message must be from the user');
  return out;
}

/** Chat with the local Hermes agent. Protected by the panel token like every /api route. */
export function registerHermesRoutes(app: FastifyInstance) {
  app.get('/api/hermes/status', async () => {
    if (!HERMES_KEY) return { ok: false, error: 'HERMES_API_KEY is not set' };
    try {
      const r = await fetch(`${HERMES_URL}/models`, {
        headers: { Authorization: `Bearer ${HERMES_KEY}` },
        signal: AbortSignal.timeout(5000),
      });
      return { ok: r.ok, status: r.status };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  /** All visible Hermes sessions (web, terminal, cron), newest first. */
  app.get('/api/hermes/sessions', async (req) => {
    const q = String((req.query as { q?: string }).q ?? '').trim().toLowerCase();
    const body = await hermesGet('/api/sessions?limit=200');
    const data = Array.isArray(body.data) ? (body.data as Row[]) : [];
    const sessions = data
      .filter((s) => !s.hidden && !s.archived && !s.is_internal_child)
      .map((s) => ({
        id: String(s.id),
        title: String(s.title || s.preview || 'Untitled'),
        preview: String(s.preview || ''),
        source: String(s.source || ''),
        lastActive: Number(s.last_active ?? s.started_at ?? 0),
        messageCount: Number(s.message_count ?? 0),
        pinned: Boolean(s.pinned),
      }))
      .filter((s) => !q || s.title.toLowerCase().includes(q) || s.preview.toLowerCase().includes(q))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActive - a.lastActive);
    return { sessions };
  });

  /** One session's transcript, oldest first, reduced to what the panel shows. */
  app.get('/api/hermes/sessions/:id/messages', async (req) => {
    const { id } = req.params as { id: string };
    if (!SESSION_ID.test(id)) throw bad('Invalid session id');
    const body = await hermesGet(`/api/sessions/${encodeURIComponent(id)}/messages?limit=500`);
    const data = Array.isArray(body.data) ? (body.data as Row[]) : [];
    const messages = data
      .filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'tool')
      .sort((a, b) => Number(a.id) - Number(b.id))
      .map((m) => ({
        role: String(m.role),
        content: typeof m.content === 'string' ? m.content : '',
        reasoning: String(m.reasoning_content || m.reasoning || ''),
        toolName: m.tool_name ? String(m.tool_name) : null,
        toolCalls: m.tool_calls ?? null,
      }));
    return { messages };
  });

  app.post('/api/hermes/chat', async (req, reply) => {
    const key = needKey();
    const body = (req.body ?? {}) as { messages?: unknown; sessionId?: unknown };
    const messages = cleanMessages(body.messages);
    const sessionId = body.sessionId;
    if (sessionId != null && (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId))) throw bad('Invalid sessionId');

    // Stop the Hermes turn if the browser goes away mid-answer.
    const ac = new AbortController();
    reply.raw.on('close', () => ac.abort());

    let upstream: Response;
    try {
      upstream = await fetch(`${HERMES_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          ...(sessionId ? { 'X-Hermes-Session-Id': sessionId } : {}),
        },
        body: JSON.stringify({ model: 'hermes-agent', stream: true, messages }),
        signal: ac.signal,
      });
    } catch (e) {
      throw bad(`Hermes is unreachable: ${(e as Error).message}`, 502);
    }
    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text().catch(() => '');
      let parsed: unknown = {};
      try { parsed = JSON.parse(text); } catch (_) { /* not JSON */ }
      const msg = errorText(parsed, upstream.status);
      throw bad(msg === `Hermes returned ${upstream.status}` && text ? `${msg}: ${text.slice(0, 300)}` : msg, upstream.status === 409 ? 409 : 502);
    }

    // Pass the event stream through, plus the session id Hermes assigned.
    const sid = upstream.headers.get('x-hermes-session-id');
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...(sid && SESSION_ID.test(sid) ? { 'X-Hermes-Session-Id': sid } : {}),
    });
    const stream = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream);
    stream.on('error', () => { if (!reply.raw.writableEnded) reply.raw.end(); });
    stream.pipe(reply.raw);
  });
}
