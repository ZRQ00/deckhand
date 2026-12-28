import type { Readable } from 'node:stream';
import type { Transport } from './transport.js';

/** A workload discovered on a host, normalized across runtimes. */
export interface DiscoveredApp {
  provider: string;
  /** Display name: compose service name when available, else container name. */
  name: string;
  /** Grouping key, e.g. the docker compose project. */
  group?: string;
  /** Provider-native identifier (container name for docker). */
  ref: string;
  id: string;
  image: string;
  /** e.g. running, exited, restarting */
  state: string;
  /** Human status text, e.g. "Up 3 hours (healthy)" */
  status: string;
  ports: string[];
  /** Read from OCI labels if the image was built with them. */
  build?: { source?: string; revision?: string };
  labels: Record<string, string>;
}

export interface AppDetail {
  name: string;
  id: string;
  image: string;
  state: string;
  startedAt?: string;
  health?: string;
  restartCount: number;
  ports: string[];
  build?: { source?: string; revision?: string };
  stats?: { cpuPercent: number; memUsedBytes: number; memLimitBytes: number };
  /** Detected database engine inside the container, if any. */
  engine?: 'postgres' | 'caddy';
}

export interface LogStream {
  stream: Readable;
  /** When true the stream is raw bytes; when false it uses docker's mux framing. */
  tty: boolean;
}

export interface DeployImageOptions {
  /** How long to wait for the new container to come up healthy. Default 90s. */
  healthTimeoutMs?: number;
  /** Optional URL probed from the host itself (curl) after start, e.g. http://127.0.0.1:8080/health */
  probeUrl?: string;
}

export interface DeployImageResult {
  /** The image the app was running before this deploy. Kept for instant rollback. */
  previousImage: string;
}

/**
 * A RuntimeProvider knows how to discover and manage workloads for one
 * runtime (docker first; podman, systemd, pm2, k8s later). It only ever
 * talks to the machine through a Transport.
 */
export interface RuntimeProvider {
  id: string;
  /** Is this runtime present and reachable on the host? */
  detect(t: Transport): Promise<boolean>;
  version(t: Transport): Promise<string>;
  listApps(t: Transport): Promise<DiscoveredApp[]>;
  appDetail(t: Transport, ref: string): Promise<AppDetail>;
  /** CPU / memory for several running workloads at once, keyed by ref. Missing refs had no sample. */
  statsMany(t: Transport, refs: string[]): Promise<Record<string, NonNullable<AppDetail['stats']>>>;
  logs(t: Transport, ref: string, opts?: { follow?: boolean; tail?: number }): Promise<LogStream>;
  action(t: Transport, ref: string, action: 'start' | 'stop' | 'restart'): Promise<void>;
  /**
   * Replace the app's running container with the same configuration but a new
   * image. Health-checks the result and restores the previous container if it
   * fails. Resolves only on a healthy swap.
   */
  deployImage(t: Transport, ref: string, image: string, opts?: DeployImageOptions): Promise<DeployImageResult>;
}
