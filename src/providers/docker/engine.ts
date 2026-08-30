import http from 'node:http';
import { Transform } from 'node:stream';
import type { Readable } from 'node:stream';
import type { Transport } from '../../core/transport.js';

export class DockerEngineError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'DockerEngineError';
  }
}

/**
 * A minimal Docker Engine API client. Instead of shelling out to the docker
 * CLI and parsing text, we speak HTTP directly to /var/run/docker.sock,
 * reached through whatever Transport we were given (an SSH channel for
 * remote hosts). Node's http client accepts any Duplex as a "socket",
 * which is exactly what the custom agent below provides.
 */
export class DockerEngine {
  private agent: http.Agent;

  constructor(transport: Transport, socketPath = '/var/run/docker.sock') {
    this.agent = new http.Agent({ keepAlive: false });
    (this.agent as unknown as {
      createConnection: (opts: unknown, cb: (err: Error | null, socket?: unknown) => void) => void;
    }).createConnection = (_opts, cb) => {
      transport.openUnixSocket(socketPath).then(
        (sock) => cb(null, sock),
        (err: Error) => cb(err),
      );
    };
  }

  private raw(method: string, path: string, body?: unknown): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        {
          agent: this.agent,
          method,
          path,
          host: 'localhost',
          headers: {
            'Content-Type': 'application/json',
            ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          },
        },
        resolve,
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  private async readBody(res: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of res) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }

  /** Request that resolves with a parsed JSON body (or undefined for 204s). */
  async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, path, body);
    const text = await this.readBody(res);
    const status = res.statusCode ?? 500;
    if (status >= 400) {
      let msg = text;
      try {
        msg = (JSON.parse(text) as { message?: string }).message ?? text;
      } catch { /* not json */ }
      throw new DockerEngineError(status, msg.trim() || `docker api returned ${status}`);
    }
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }

  /** Request that resolves with the raw response stream (used for log follow). */
  async stream(method: string, path: string): Promise<Readable> {
    const res = await this.raw(method, path);
    const status = res.statusCode ?? 500;
    if (status >= 400) {
      const text = await this.readBody(res);
      throw new DockerEngineError(status, text.trim() || `docker api returned ${status}`);
    }
    return res;
  }
}

/**
 * Log streams from containers without a TTY use docker's multiplex framing:
 * an 8 byte header (stream type, three zero bytes, uint32BE payload length)
 * before each payload. This transform strips the headers so the consumer
 * sees plain log bytes.
 */
export function demux(): Transform {
  let buf = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 8) {
        const size = buf.readUInt32BE(4);
        if (buf.length < 8 + size) break;
        this.push(buf.subarray(8, 8 + size));
        buf = buf.subarray(8 + size);
      }
      cb();
    },
    flush(cb) {
      if (buf.length) this.push(buf);
      cb();
    },
  });
}
