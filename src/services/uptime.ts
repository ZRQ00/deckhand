import { apps, hosts, uptime } from '../db/index.js';
import { getTransport } from './hosts.js';
import { shq } from '../core/transport.js';

const INTERVAL_MS = 60_000;

/**
 * Every minute, each linked app with a probe URL gets a curl from its own
 * host. Probing from the host (not from the control plane) means services
 * bound to 127.0.0.1 or an internal network are still checkable, and the
 * measurement reflects the machine actually serving traffic.
 */
async function sampleOnce(): Promise<void> {
  for (const app of apps.list()) {
    if (!app.probe_url) continue;
    const host = hosts.get(app.host_id);
    if (!host) continue;
    try {
      const t = await getTransport(host);
      const res = await t.exec(
        `curl -sS -o /dev/null -w '%{http_code} %{time_total}' --max-time 8 ${shq(app.probe_url)}`,
        { timeoutMs: 15_000 },
      );
      const [codeStr, timeStr] = res.stdout.trim().split(/\s+/);
      const code = Number(codeStr) || 0;
      const ms = Math.round((Number(timeStr) || 0) * 1000);
      uptime.insert(app.id, code >= 200 && code < 400, code, ms);
    } catch {
      // SSH itself failed: the app is unreachable from our point of view.
      uptime.insert(app.id, false, null, null);
    }
  }
}

export function startUptimeSampler(): void {
  void sampleOnce();
  setInterval(() => void sampleOnce(), INTERVAL_MS).unref();
}
