import type { FastifyInstance } from 'fastify';
import { hosts, type HostRow } from '../db/index.js';
import { storageFolders, storagePrune, storageRemove, storageSummary } from '../services/storage.js';
import { channels, recentEvents, testChannel, notify } from '../services/notify.js';
import { firingNow, getRules, setRules, type AlertRules } from '../services/monitor.js';
import { getBackupSettings, runSchedule, schedules, setBackupDir } from '../services/scheduler.js';

function mustHost(id: string): HostRow {
  const h = hosts.get(id);
  if (!h) throw Object.assign(new Error('Unknown host'), { statusCode: 404 });
  return h;
}

/** Storage, alerts and backup schedules. */
export function registerOpsRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------ storage
  app.get('/api/hosts/:id/storage', async (req) => {
    const q = req.query as { fresh?: string };
    return storageSummary(mustHost((req.params as { id: string }).id), q.fresh === '1');
  });
  app.post('/api/hosts/:id/storage/prune', async (req) => {
    const b = req.body as { target?: string };
    return storagePrune(mustHost((req.params as { id: string }).id), String(b?.target ?? ''));
  });
  app.post('/api/hosts/:id/storage/remove', async (req) => {
    const b = req.body as { kind?: string; id?: string; confirm?: string };
    return storageRemove(mustHost((req.params as { id: string }).id), String(b?.kind ?? ''), String(b?.id ?? ''), b?.confirm);
  });
  app.get('/api/hosts/:id/storage/folders', async (req) => {
    const q = req.query as { path?: string };
    return storageFolders(mustHost((req.params as { id: string }).id), q.path || '/');
  });

  // ------------------------------------------------------------- alerts
  app.get('/api/alerts', async () => ({
    rules: getRules(), channels: channels.list(), events: recentEvents(100), firing: firingNow(),
  }));
  app.put('/api/alerts/rules', async (req) => setRules((req.body ?? {}) as Partial<AlertRules>));
  app.post('/api/alerts/channels', async (req) => {
    const b = req.body as { kind?: string; name?: string; config?: Record<string, unknown> };
    return channels.add(String(b?.kind ?? ''), String(b?.name ?? ''), b?.config ?? {});
  });
  app.patch('/api/alerts/channels/:cid', async (req) => {
    const b = req.body as { enabled?: boolean };
    channels.setEnabled((req.params as { cid: string }).cid, Boolean(b?.enabled));
    return { ok: true };
  });
  app.delete('/api/alerts/channels/:cid', async (req) => {
    channels.remove((req.params as { cid: string }).cid);
    return { ok: true };
  });
  app.post('/api/alerts/channels/:cid/test', async (req) => testChannel((req.params as { cid: string }).cid));
  app.post('/api/alerts/test-all', async () => notify('info', 'test', 'deckhand test alert', 'Sent from the Alerts page.', { force: true }));

  // ---------------------------------------------------------- schedules
  app.get('/api/schedules', async () => ({ schedules: schedules.list(), ...getBackupSettings() }));
  app.put('/api/schedules', async (req) => schedules.upsert((req.body ?? {}) as Parameters<typeof schedules.upsert>[0]));
  app.delete('/api/schedules/:sid', async (req) => { schedules.remove((req.params as { sid: string }).sid); return { ok: true }; });
  app.post('/api/schedules/:sid/run', async (req) => runSchedule((req.params as { sid: string }).sid));
  app.put('/api/settings/backup-dir', async (req) => setBackupDir(String((req.body as { backupDir?: string })?.backupDir ?? '')));
}
