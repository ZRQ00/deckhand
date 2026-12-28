import { Client } from 'ssh2';
import { PassThrough } from 'node:stream';
import type { Duplex } from 'node:stream';
import type { ExecOptions, ExecResult, Transport } from '../core/transport.js';

export interface SSHConfig {
  host: string;
  port: number;
  username: string;
  /** PEM private key contents. */
  privateKey: string;
  passphrase?: string;
}

export class SSHTransport implements Transport {
  private closeHandlers: Array<() => void> = [];
  private closed = false;

  private constructor(private conn: Client, public readonly label: string) {
    conn.on('error', () => this.fireClose());
    conn.on('close', () => this.fireClose());
  }

  private fireClose() {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.closeHandlers) {
      try { fn(); } catch { /* ignore */ }
    }
  }

  static connect(cfg: SSHConfig): Promise<SSHTransport> {
    return new Promise((resolve, reject) => {
      const conn = new Client();
      const onError = (err: Error) => reject(new Error(`SSH to ${cfg.username}@${cfg.host}:${cfg.port} failed: ${err.message}`));
      conn.once('error', onError);
      conn.once('ready', () => {
        conn.removeListener('error', onError);
        resolve(new SSHTransport(conn, `${cfg.username}@${cfg.host}`));
      });
      conn.connect({
        host: cfg.host,
        port: cfg.port,
        username: cfg.username,
        privateKey: cfg.privateKey,
        passphrase: cfg.passphrase,
        readyTimeout: 15_000,
        keepaliveInterval: 10_000,
        keepaliveCountMax: 3,
      });
    });
  }

  exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const timeoutMs = opts.timeoutMs ?? 30_000;
    return new Promise((resolve, reject) => {
      this.conn.exec(command, (err, stream) => {
        if (err) return reject(err);
        let stdout = '';
        let stderr = '';
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          stream.close();
          reject(new Error(`Command timed out after ${timeoutMs}ms: ${command.slice(0, 160)}`));
        }, timeoutMs);
        stream.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
        stream.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
        stream.on('close', (code: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ code: code ?? 0, stdout, stderr });
        });
        stream.on('error', (e: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(e);
        });
      });
    });
  }

  execStream(command: string): Promise<NodeJS.ReadableStream> {
    return new Promise((resolve, reject) => {
      this.conn.exec(command, (err, stream) => {
        if (err) return reject(err);
        const out = new PassThrough();
        stream.on('data', (d: Buffer) => out.write(d));
        stream.stderr.on('data', (d: Buffer) => out.write(d));
        stream.on('close', () => out.end());
        stream.on('error', (e: Error) => out.destroy(e));
        out.on('close', () => stream.close());
        resolve(out);
      });
    });
  }

  openUnixSocket(socketPath: string): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      this.conn.openssh_forwardOutStreamLocal(socketPath, (err, channel) => {
        if (err) {
          reject(new Error(
            `Cannot open ${socketPath} on ${this.label}: ${err.message}. ` +
            `The SSH user usually needs to be in the docker group.`,
          ));
        } else {
          resolve(channel as unknown as Duplex);
        }
      });
    });
  }

  onClose(fn: () => void): void {
    this.closeHandlers.push(fn);
  }

  close(): Promise<void> {
    this.conn.end();
    return Promise.resolve();
  }
}
