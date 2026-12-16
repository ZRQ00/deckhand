import type { FastifyInstance } from 'fastify';
import { db, hosts, type HostRow } from '../db/index.js';
import { getTransport } from '../services/hosts.js';

/**
 * Power: what the server's parts draw, sampled every SAMPLE_MS and kept as
 * one-minute averages for 30 days.
 *
 *   GPU   nvidia-smi power.draw (all NVIDIA cards summed)
 *   CPU   Intel/AMD RAPL package energy counter (/sys/class/powercap), turned
 *         into watts from the change between samples. Linux makes this
 *         root-only; the page explains the one-line rule that opens it up.
 *   AI    whether Ollama has a model loaded (GET /api/ps on the host), so the
 *         page can show what "model loaded but idle" costs.
 *
 * Nothing here can see the motherboard, drives, fans or power-supply losses;
 * an optional "everything else" estimate (watts) covers that until a smart
 * plug is added.
 */

const SAMPLE_MS = Number(process.env.DECKHAND_POWER_SAMPLE_MS) || 10_000;
const KEEP_DAYS = 30;
const RAPL = process.env.DECKHAND_RAPL_PATH || '/sys/class/powercap/intel-rapl:0';
const OLLAMA = process.env.DECKHAND_OLLAMA_URL || 'http://127.0.0.1:11434';

db.exec(`
CREATE TABLE IF NOT EXISTS power_minutes (
  host_id TEXT NOT NULL,
  ts INTEGER NOT NULL,          -- start of the minute, ms
  gpu_w REAL,                   -- average over the minute; NULL = not measured
  cpu_w REAL,
  gpu_util REAL,
  loaded REAL,                  -- share of samples with an Ollama model loaded (0..1)
  samples INTEGER NOT NULL,
  PRIMARY KEY (host_id, ts)
);
CREATE TABLE IF NOT EXISTS power_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

// ------------------------------------------------------------- settings

interface PowerSettings { rate: number; otherWatts: number; currency: string }
const DEFAULTS: PowerSettings = { rate: 0.25, otherWatts: 0, currency: '$' };

function getSettings(): PowerSettings {
  const rows = db.prepare('SELECT key, value FROM power_settings').all() as Array<{ key: string; value: string }>;
  const s: Record<string, unknown> = { ...DEFAULTS };
  for (const r of rows) { try { s[r.key] = JSON.parse(r.value); } catch { /* ignore */ } }
  return s as unknown as PowerSettings;
}

function setSettings(input: Partial<PowerSettings>): PowerSettings {
  const cur = getSettings();
  const rate = input.rate === undefined ? cur.rate : Number(input.rate);
  const other = input.otherWatts === undefined ? cur.otherWatts : Number(input.otherWatts);
  if (!Number.isFinite(rate) || rate < 0 || rate > 5) throw Object.assign(new Error('Rate must be between 0 and 5 per kWh'), { statusCode: 400 });
  if (!Number.isFinite(other) || other < 0 || other > 2000) throw Object.assign(new Error('Everything-else estimate must be 0 to 2000 W'), { statusCode: 400 });
  const currency = typeof input.currency === 'string' && input.currency.trim() ? input.currency.trim().slice(0, 3) : cur.currency;
  const put = db.prepare('INSERT INTO power_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  put.run('rate', JSON.stringify(rate));
  put.run('otherWatts', JSON.stringify(other));
  put.run('currency', JSON.stringify(currency));
  return getSettings();
}

// -------------------------------------------------------------- sampling

interface Live {
  at: number;
  gpu: { watts: number; util: number; memUsedMiB: number; pstate: string; tempC: number | null; fanPct: number | null; name: string } | null;
  gpuError: string | null;
  cpuW: number | null;
  cpuAccess: 'ok' | 'denied' | 'missing';
  models: Array<{ name: string; sizeVram: number; until: string | null }> | null;
  ollama: 'ok' | 'down' | 'missing';
}

const live = new Map<string, Live>();
const lastEnergy = new Map<string, { uj: number; at: number; max: number }>();
const minute = new Map<string, { ts: number; gpu: number[]; cpu: number[]; util: number[]; loaded: number[] }>();

const COMMAND = [
  'nvidia-smi --query-gpu=power.draw,utilization.gpu,memory.used,pstate,temperature.gpu,fan.speed,name --format=csv,noheader,nounits 2>&1',
  'echo __RAPL__',
  `cat ${RAPL}/energy_uj ${RAPL}/max_energy_range_uj 2>&1`,
  'echo __OLLAMA__',
  `curl -s -m 2 ${OLLAMA}/api/ps 2>/dev/null || echo __NO_CURL_OR_DOWN__`,
].join('; ');

function num(s: string | undefined): number | null {
  const n = Number(String(s ?? '').trim());
  return Number.isFinite(n) ? n : null;
}

async function sampleHost(h: HostRow) {
  const t = await getTransport(h);
  const r = await t.exec(COMMAND, { timeoutMs: 8_000 });
  const now = Date.now();
  const [gpuPart = '', rest = ''] = r.stdout.split('__RAPL__');
  const [raplPart = '', ollamaPart = ''] = rest.split('__OLLAMA__');

  // GPU: one CSV line per card.
  let gpu: Live['gpu'] = null;
  let gpuError: string | null = null;
  const lines = gpuPart.trim().split('\n').filter(Boolean);
  const cards = lines.map((l) => l.split(',').map((x) => x.trim())).filter((f) => f.length >= 7 && num(f[0]) !== null);
  if (cards.length) {
    gpu = {
      watts: cards.reduce((a, f) => a + (num(f[0]) ?? 0), 0),
      util: Math.max(...cards.map((f) => num(f[1]) ?? 0)),
      memUsedMiB: cards.reduce((a, f) => a + (num(f[2]) ?? 0), 0),
      pstate: cards[0][3],
      tempC: num(cards[0][4]),
      fanPct: num(cards[0][5]),
      name: cards.length > 1 ? `${cards.length} × ${cards[0][6]}` : cards[0][6],
    };
  } else if (lines.length) {
    gpuError = /not found/i.test(gpuPart) ? 'nvidia-smi is not installed on this host'
      : /couldn't communicate|driver/i.test(gpuPart) ? 'The NVIDIA driver is not loaded (nvidia-smi can\'t reach it)'
      : lines[0].slice(0, 200);
  }

  // CPU: watts from the change in the RAPL energy counter since the last sample.
  let cpuW: number | null = null;
  let cpuAccess: Live['cpuAccess'] = 'ok';
  const [eLine = '', maxLine = ''] = raplPart.trim().split('\n');
  if (/permission denied/i.test(raplPart)) cpuAccess = 'denied';
  else if (/no such file/i.test(raplPart) || num(eLine) === null) cpuAccess = 'missing';
  else {
    const uj = num(eLine)!;
    const max = num(maxLine) ?? 2 ** 32;
    const prev = lastEnergy.get(h.id);
    if (prev && now > prev.at) {
      const delta = uj >= prev.uj ? uj - prev.uj : uj + prev.max - prev.uj; // counter wrapped
      const w = delta / 1e6 / ((now - prev.at) / 1000);
      if (w >= 0 && w < 2000) cpuW = Math.round(w * 10) / 10;
    }
    lastEnergy.set(h.id, { uj, at: now, max });
  }

  // Ollama: which models are loaded.
  let models: Live['models'] = null;
  let ollama: Live['ollama'] = 'missing';
  const oj = ollamaPart.trim();
  if (oj.startsWith('{')) {
    try {
      const d = JSON.parse(oj) as { models?: Array<{ name: string; size_vram?: number; expires_at?: string }> };
      models = (d.models ?? []).map((m) => ({ name: m.name, sizeVram: m.size_vram ?? 0, until: m.expires_at ?? null }));
      ollama = 'ok';
    } catch { ollama = 'down'; }
  } else if (oj) ollama = 'down';

  live.set(h.id, { at: now, gpu, gpuError, cpuW, cpuAccess, models, ollama });

  // Fold into the current minute; write the minute out when it rolls over.
  const ts = Math.floor(now / 60_000) * 60_000;
  let m = minute.get(h.id);
  if (m && m.ts !== ts) { flush(h.id, m); m = undefined; }
  if (!m) { m = { ts, gpu: [], cpu: [], util: [], loaded: [] }; minute.set(h.id, m); }
  if (gpu) { m.gpu.push(gpu.watts); m.util.push(gpu.util); }
  if (cpuW !== null) m.cpu.push(cpuW);
  if (models) m.loaded.push(models.length ? 1 : 0);
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function flush(hostId: string, m: { ts: number; gpu: number[]; cpu: number[]; util: number[]; loaded: number[] }) {
  const samples = Math.max(m.gpu.length, m.cpu.length, m.loaded.length);
  if (!samples) return;
  db.prepare(`INSERT OR REPLACE INTO power_minutes (host_id, ts, gpu_w, cpu_w, gpu_util, loaded, samples)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(hostId, m.ts, avg(m.gpu), avg(m.cpu), avg(m.util), avg(m.loaded), samples);
}

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    for (const h of hosts.list()) {
      try { await sampleHost(h); } catch { /* host down: no sample this round */ }
    }
  } finally {
    busy = false;
  }
}

function prune() {
  db.prepare('DELETE FROM power_minutes WHERE ts < ?').run(Date.now() - KEEP_DAYS * 86_400_000);
}

// ---------------------------------------------------------------- report

type Row = { ts: number; gpu_w: number | null; cpu_w: number | null; gpu_util: number | null; loaded: number | null; samples: number };

function startOfDay(at: number, tz: string): number {
  // Midnight in the viewer's time zone, as epoch ms.
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(at));
  const g = (k: string) => Number(p.find((x) => x.type === k)?.value);
  const sinceMidnight = ((g('hour') * 60 + g('minute')) * 60 + g('second')) * 1000 + (at % 1000);
  return at - sinceMidnight;
}

function report(h: HostRow, range: string, tz: string) {
  const s = getSettings();
  const now = Date.now();
  const span = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 }[range] ?? 86_400_000;
  const bucket = { '24h': 5 * 60_000, '7d': 60 * 60_000, '30d': 4 * 60 * 60_000 }[range] ?? 5 * 60_000;

  const rows = db.prepare('SELECT ts, gpu_w, cpu_w, gpu_util, loaded, samples FROM power_minutes WHERE host_id = ? AND ts >= ? ORDER BY ts')
    .all(h.id, now - Math.max(span, 31 * 86_400_000)) as Row[];
  // Include the minute still being collected, so a fresh install shows numbers right away.
  const open = minute.get(h.id);
  if (open && (open.gpu.length || open.cpu.length || open.loaded.length) && !rows.some((r) => r.ts === open.ts)) {
    rows.push({ ts: open.ts, gpu_w: avg(open.gpu), cpu_w: avg(open.cpu), gpu_util: avg(open.util), loaded: avg(open.loaded), samples: Math.max(open.gpu.length, open.cpu.length, open.loaded.length) });
  }

  // kWh from one-minute averages: each measured minute adds W/60 Wh.
  const energy = (from: number) => {
    let gpu = 0; let cpu = 0; let minutes = 0;
    for (const r of rows) {
      if (r.ts < from) continue;
      if (r.gpu_w !== null) gpu += r.gpu_w / 60;
      if (r.cpu_w !== null) cpu += r.cpu_w / 60;
      minutes++;
    }
    const other = (s.otherWatts * minutes) / 60;
    const kwh = (gpu + cpu + other) / 1000;
    return { kwh, gpuKwh: gpu / 1000, cpuKwh: cpu / 1000, otherKwh: other / 1000, cost: kwh * s.rate, minutes, coverage: Math.min(1, minutes / Math.max(1, (now - from) / 60_000)) };
  };

  const dayStart = startOfDay(now, tz);
  const monthStart = (() => {
    const d = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
    const day = Number(d.slice(8, 10));
    return startOfDay(now - (day - 1) * 86_400_000, tz);
  })();

  // Chart series: bucketed averages over the chosen range.
  const from = now - span;
  const buckets = new Map<number, { gpu: number[]; cpu: number[]; loaded: number[]; util: number[] }>();
  for (const r of rows) {
    if (r.ts < from) continue;
    const b = Math.floor(r.ts / bucket) * bucket;
    const x = buckets.get(b) ?? { gpu: [], cpu: [], loaded: [], util: [] };
    if (r.gpu_w !== null) x.gpu.push(r.gpu_w);
    if (r.cpu_w !== null) x.cpu.push(r.cpu_w);
    if (r.loaded !== null) x.loaded.push(r.loaded);
    if (r.gpu_util !== null) x.util.push(r.gpu_util);
    buckets.set(b, x);
  }
  const series = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([t, x]) => ({
    t, gpu: avg(x.gpu), cpu: avg(x.cpu), loaded: avg(x.loaded), util: avg(x.util),
  }));

  // What a loaded-but-idle model costs: idle GPU minutes with vs without a model loaded.
  const idle = rows.filter((r) => r.ts >= now - 7 * 86_400_000 && r.gpu_w !== null && (r.gpu_util ?? 0) < 5);
  const idleLoaded = idle.filter((r) => (r.loaded ?? 0) >= 0.5);
  const idleEmpty = idle.filter((r) => r.loaded !== null && (r.loaded ?? 0) < 0.5);
  const busyMin = rows.filter((r) => r.ts >= now - 7 * 86_400_000 && (r.gpu_util ?? 0) >= 5);
  const meanW = (rs: Row[]) => (rs.length ? rs.reduce((a, r) => a + (r.gpu_w ?? 0), 0) / rs.length : null);
  const loadedW = meanW(idleLoaded);
  const emptyW = meanW(idleEmpty);
  const days7 = Math.max(1, Math.min(7, rows.length ? (now - rows[0].ts) / 86_400_000 : 1));

  // Per-day table (also the chart's table view).
  const days: Array<{ day: string; kwh: number; cost: number; gpuKwh: number; cpuKwh: number; busyMinutes: number; minutes: number }> = [];
  for (let i = 0; i < 14; i++) {
    const start = startOfDay(now - i * 86_400_000, tz);
    const end = i === 0 ? now + 1 : startOfDay(now - (i - 1) * 86_400_000, tz);
    let g = 0; let c = 0; let mins = 0; let busyM = 0;
    for (const r of rows) {
      if (r.ts < start || r.ts >= end) continue;
      if (r.gpu_w !== null) g += r.gpu_w / 60;
      if (r.cpu_w !== null) c += r.cpu_w / 60;
      if ((r.gpu_util ?? 0) >= 5) busyM++;
      mins++;
    }
    if (!mins) continue;
    const kwh = (g + c + (s.otherWatts * mins) / 60) / 1000;
    days.push({
      day: new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(start + 3_600_000)),
      kwh, cost: kwh * s.rate, gpuKwh: g / 1000, cpuKwh: c / 1000, busyMinutes: busyM, minutes: mins,
    });
  }

  const cur = live.get(h.id) ?? null;
  return {
    host: h.name,
    settings: s,
    sampleSeconds: SAMPLE_MS / 1000,
    live: cur,
    range, bucketMinutes: bucket / 60_000, series,
    today: energy(dayStart),
    month: energy(monthStart),
    last24h: energy(now - 86_400_000),
    idle: {
      loadedIdleW: loadedW, emptyIdleW: emptyW,
      extraW: loadedW !== null && emptyW !== null ? loadedW - emptyW : null,
      loadedIdleHoursPerDay: (idleLoaded.length / 60) / days7,
      busyHoursPerDay: (busyMin.length / 60) / days7,
      busyAvgW: busyMin.length ? busyMin.reduce((a, r) => a + (r.gpu_w ?? 0), 0) / busyMin.length : null,
    },
    days,
    firstSampleAt: rows.length ? rows[0].ts : null,
  };
}

// ---------------------------------------------------------------- routes

export function registerPowerRoutes(app: FastifyInstance) {
  app.get('/api/power', async (req) => {
    const q = req.query as { host?: string; range?: string; tz?: string };
    const list = hosts.list();
    const h = (q.host && list.find((x) => x.id === q.host)) || list.find((x) => x.kind === 'local') || list[0];
    if (!h) throw Object.assign(new Error('Add a host first'), { statusCode: 404 });
    let tz = q.tz || 'UTC';
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { tz = 'UTC'; }
    return { hosts: list.map((x) => ({ id: x.id, name: x.name })), hostId: h.id, ...report(h, q.range ?? '24h', tz) };
  });

  app.put('/api/power/settings', async (req) => setSettings((req.body ?? {}) as Partial<PowerSettings>));

  // Sampling starts with the routes, so wiring this file in is all it takes.
  void tick();
  setInterval(() => void tick(), SAMPLE_MS).unref();
  prune();
  setInterval(prune, 6 * 3_600_000).unref();
}
