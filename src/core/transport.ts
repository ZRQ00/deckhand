import type { Duplex } from 'node:stream';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  /** Kill the command and reject if it runs longer than this. Default 30s. */
  timeoutMs?: number;
}

/**
 * A Transport is "a way to talk to a machine". Everything above this layer
 * (runtime providers, builders, probes) is transport-agnostic: it can run
 * commands, stream their output, and open a byte pipe to a unix socket on
 * the remote side. SSH is the first implementation; a local transport,
 * a Kubernetes exec transport, or a cloud agent can slot in later without
 * touching providers or builders.
 */
export interface Transport {
  /** Run a command to completion and capture its output. */
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;

  /** Run a command and get its combined stdout+stderr as a live stream. */
  execStream(command: string): Promise<NodeJS.ReadableStream>;

  /**
   * Open a duplex byte stream to a unix socket on the remote machine.
   * This is how the Docker provider reaches /var/run/docker.sock without
   * shelling out to the docker CLI.
   */
  openUnixSocket(socketPath: string): Promise<Duplex>;

  /** Register a callback for when the underlying connection dies. */
  onClose(fn: () => void): void;

  close(): Promise<void>;
}

/** Quote a string for safe interpolation into a POSIX shell command. */
export function shq(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
