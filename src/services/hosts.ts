import { SSHTransport } from '../transports/ssh.js';
import { LocalTransport } from '../transports/local.js';
import type { Transport } from '../core/transport.js';
import { open } from '../core/crypto.js';
import type { HostRow } from '../db/index.js';

const pool = new Map<string, Promise<Transport>>();

/**
 * One live connection per host, created lazily and dropped from the pool
 * when it dies so the next call reconnects transparently. Local hosts get
 * a LocalTransport, which never disconnects.
 */
export function getTransport(host: HostRow): Promise<Transport> {
  let entry = pool.get(host.id);
  if (!entry) {
    if (host.kind === 'local') {
      entry = Promise.resolve(new LocalTransport());
    } else {
      entry = SSHTransport.connect({
        host: host.hostname,
        port: host.port,
        username: host.username,
        privateKey: open(host.private_key_enc),
      }).then((t) => {
        t.onClose(() => pool.delete(host.id));
        return t;
      });
      entry.catch(() => pool.delete(host.id));
    }
    pool.set(host.id, entry);
  }
  return entry;
}

export async function dropTransport(hostId: string): Promise<void> {
  const entry = pool.get(hostId);
  pool.delete(hostId);
  if (entry) {
    try {
      const t = await entry;
      await t.close();
    } catch { /* already dead */ }
  }
}

/** Connect with throwaway credentials to validate a host before saving it. */
export async function testConnection(cfg: {
  hostname: string;
  port: number;
  username: string;
  privateKey: string;
}): Promise<Transport> {
  return SSHTransport.connect({
    host: cfg.hostname,
    port: cfg.port,
    username: cfg.username,
    privateKey: cfg.privateKey,
  });
}
