import { exec as cpExec, spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import type { Duplex } from 'node:stream';
import type { ExecOptions, ExecResult, Transport } from '../core/transport.js';

/**
 * Runs everything on the machine deckhand itself is hosted on. No SSH, no
 * loopback keypair: commands go through /bin/sh and the docker socket is
 * dialed directly. Useful when the control plane lives on one of the
 * servers it manages, which is common for small fleets.
 *
 * Everything above the Transport seam (docker provider, builder, probes)
 * cannot tell the difference between this and an SSH connection.
 */
export class LocalTransport implements Transport {
  readonly label = `local (${os.hostname()})`;

  exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const timeoutMs = opts.timeoutMs ?? 30_000;
    return new Promise((resolve, reject) => {
      cpExec(
        command,
        { shell: '/bin/sh', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err && (err as { killed?: boolean }).killed) {
            return reject(new Error(`Command timed out after ${timeoutMs}ms: ${command.slice(0, 160)}`));
          }
          // A numeric code means the command ran and exited non-zero, which
          // callers handle themselves. Anything else is a spawn failure.
          if (err && typeof err.code !== 'number') return reject(err);
          resolve({ code: err ? Number(err.code) : 0, stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
  }

  execStream(command: string): Promise<NodeJS.ReadableStream> {
    const child = spawn('/bin/sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = new PassThrough();
    child.stdout.pipe(out, { end: false });
    child.stderr.pipe(out, { end: false });
    child.on('close', () => out.end());
    child.on('error', (e) => out.destroy(e));
    // The reader went away (closed log view): don't leave "journalctl -f" running forever.
    out.on('close', () => { if (child.exitCode === null) child.kill(); });
    return Promise.resolve(out);
  }

  openUnixSocket(socketPath: string): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      const sock = net.connect(socketPath);
      sock.once('connect', () => resolve(sock));
      sock.once('error', (e: Error) => {
        reject(new Error(
          `Cannot open ${socketPath} on this machine: ${e.message}. ` +
          `The user running deckhand usually needs to be in the docker group.`,
        ));
      });
    });
  }

  onClose(_fn: () => void): void {
    // The local machine does not disconnect from itself.
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
