import type { Transport } from './transport.js';

/**
 * Request-level metrics are not a runtime concept: docker does not know what
 * an HTTP request is. They live in a reverse proxy's access logs (nginx,
 * traefik, caddy) or in app-exposed metrics endpoints. This seam exists so
 * those can be added as plugins without changing anything else.
 *
 * Planned first implementation: NginxAccessLogSource, which tails an access
 * log path over the transport and aggregates counts and status classes per
 * upstream. Until then the UI shows container stats, logs, and uptime probes.
 */
export interface RequestSample {
  ts: number;
  count: number;
  status2xx: number;
  status4xx: number;
  status5xx: number;
  p50ms?: number;
}

export interface MetricsSource {
  id: string;
  detect(t: Transport): Promise<boolean>;
  sample(t: Transport, appRef: string, windowSec: number): Promise<RequestSample | null>;
}
