import { randomUUID } from 'node:crypto';
import { db, type AlertChannelRow } from '../db/index.js';
import { open, seal } from '../core/crypto.js';

/**
 * Alert delivery. Channel settings (webhook URLs, bot tokens) are secrets,
 * so they are sealed at rest like SSH keys and never returned whole by the API.
 */

export type Severity = 'bad' | 'warn' | 'ok' | 'info';

interface NtfyConfig { server: string; topic: string; token?: string }
interface DiscordConfig { webhookUrl: string }
interface TelegramConfig { botToken: string; chatId: string }
type ChannelConfig = NtfyConfig | DiscordConfig | TelegramConfig;

class NotifyError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}

const ICON: Record<Severity, string> = { bad: '🔴', warn: '🟠', ok: '🟢', info: '🔵' };

function validate(kind: string, c: Record<string, unknown>): ChannelConfig {
  const s = (k: string, required = true) => {
    const v = typeof c[k] === 'string' ? (c[k] as string).trim() : '';
    if (required && !v) throw new NotifyError(`${k} is required`);
    return v;
  };
  if (kind === 'ntfy') {
    const server = (s('server', false) || 'https://ntfy.sh').replace(/\/+$/, '');
    if (!/^https?:\/\//.test(server)) throw new NotifyError('server must start with http:// or https://');
    const topic = s('topic');
    if (!/^[\w-]{1,64}$/.test(topic)) throw new NotifyError('topic may only contain letters, numbers, - and _');
    return { server, topic, token: s('token', false) || undefined };
  }
  if (kind === 'discord') {
    const webhookUrl = s('webhookUrl');
    if (!/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(webhookUrl)) throw new NotifyError('That does not look like a Discord webhook URL');
    return { webhookUrl };
  }
  if (kind === 'telegram') {
    const botToken = s('botToken');
    if (!/^\d+:[\w-]+$/.test(botToken)) throw new NotifyError('That does not look like a Telegram bot token');
    return { botToken, chatId: s('chatId') };
  }
  throw new NotifyError('kind must be ntfy, discord or telegram');
}

/** What the UI may see: enough to recognize a channel, not enough to use it. */
function describe(kind: string, c: ChannelConfig): string {
  if (kind === 'ntfy') { const n = c as NtfyConfig; return `${n.server}/${n.topic}${n.token ? ' (token)' : ''}`; }
  if (kind === 'discord') { const d = c as DiscordConfig; return `webhook …${d.webhookUrl.slice(-6)}`; }
  const t = c as TelegramConfig;
  return `chat ${t.chatId}`;
}

export const channels = {
  list() {
    const rows = db.prepare('SELECT * FROM alert_channels ORDER BY created_at').all() as AlertChannelRow[];
    return rows.map((r) => {
      let summary = '(unreadable: was DECKHAND_SECRET changed?)';
      try { summary = describe(r.kind, JSON.parse(open(r.config_enc)) as ChannelConfig); } catch { /* keep */ }
      return { id: r.id, kind: r.kind, name: r.name, enabled: Boolean(r.enabled), summary };
    });
  },
  add(kind: string, name: string, cfg: Record<string, unknown>) {
    const c = validate(kind, cfg ?? {});
    const id = randomUUID();
    db.prepare('INSERT INTO alert_channels (id, kind, name, config_enc, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)')
      .run(id, kind, (name || kind).slice(0, 80), seal(JSON.stringify(c)), Date.now());
    return channels.list().find((x) => x.id === id);
  },
  setEnabled(id: string, enabled: boolean) {
    db.prepare('UPDATE alert_channels SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
  },
  remove(id: string) {
    db.prepare('DELETE FROM alert_channels WHERE id = ?').run(id);
  },
  get(id: string) {
    return db.prepare('SELECT * FROM alert_channels WHERE id = ?').get(id) as AlertChannelRow | undefined;
  },
};

async function deliver(row: AlertChannelRow, severity: Severity, subject: string, message: string): Promise<void> {
  const c = JSON.parse(open(row.config_enc)) as ChannelConfig;
  const signal = AbortSignal.timeout(10_000);
  let res: Response;
  if (row.kind === 'ntfy') {
    const n = c as NtfyConfig;
    res = await fetch(`${n.server}/${n.topic}`, {
      method: 'POST', signal, body: message,
      headers: {
        Title: `${ICON[severity]} ${subject}`.replace(/[^\x20-\x7e]/g, '').trim() || 'deckhand',
        Priority: severity === 'bad' ? 'high' : 'default',
        Tags: severity === 'bad' ? 'rotating_light' : severity === 'ok' ? 'white_check_mark' : severity === 'warn' ? 'warning' : 'information_source',
        ...(n.token ? { Authorization: `Bearer ${n.token}` } : {}),
      },
    });
  } else if (row.kind === 'discord') {
    const color = { bad: 0xe06c5c, warn: 0xe0a458, ok: 0x35c4a2, info: 0x8fa1ad }[severity];
    res = await fetch((c as DiscordConfig).webhookUrl, {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'deckhand', embeds: [{ title: subject.slice(0, 250), description: message.slice(0, 3900), color }] }),
    });
  } else {
    const t = c as TelegramConfig;
    res = await fetch(`https://api.telegram.org/bot${t.botToken}/sendMessage`, {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: t.chatId, text: `${ICON[severity]} ${subject}\n\n${message}`.slice(0, 4000), disable_web_page_preview: true }),
    });
  }
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
}

const recent = new Map<string, number>();

/**
 * Record an alert and send it to every enabled channel. Identical subjects
 * within 10 minutes are recorded once, so a flapping service can't spam you.
 */
export async function notify(severity: Severity, kind: string, subject: string, message: string, opts: { force?: boolean } = {}) {
  const key = `${severity}|${subject}`;
  const last = recent.get(key) ?? 0;
  if (!opts.force && Date.now() - last < 10 * 60_000) return { skipped: true };
  recent.set(key, Date.now());

  const rows = (db.prepare('SELECT * FROM alert_channels WHERE enabled = 1').all() as AlertChannelRow[]);
  const delivery: Record<string, string> = {};
  await Promise.all(rows.map(async (r) => {
    try { await deliver(r, severity, subject, message); delivery[r.name] = 'sent'; } catch (e) { delivery[r.name] = `failed: ${(e as Error).message}`; }
  }));
  db.prepare('INSERT INTO alert_events (ts, severity, kind, subject, message, delivery) VALUES (?, ?, ?, ?, ?, ?)')
    .run(Date.now(), severity, kind, subject, message, JSON.stringify(delivery));
  db.prepare('DELETE FROM alert_events WHERE id <= (SELECT max(id) - 500 FROM alert_events)').run();
  return { delivery };
}

export async function testChannel(id: string) {
  const row = channels.get(id);
  if (!row) throw new NotifyError('Unknown channel', 404);
  try {
    await deliver(row, 'info', 'deckhand test', 'If you can read this, alerts from deckhand will reach you here.');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export function recentEvents(limit = 100) {
  return (db.prepare('SELECT * FROM alert_events ORDER BY id DESC LIMIT ?').all(limit) as Array<{
    id: number; ts: number; severity: string; kind: string; subject: string; message: string; delivery: string | null;
  }>).map((e) => ({ ...e, delivery: e.delivery ? JSON.parse(e.delivery) : {} }));
}
