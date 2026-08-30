import type { Transport } from './transport.js';

export interface BuildSpec {
  /** Stable id used to name the managed checkout directory on the host. */
  appId: string;
  appName: string;
  repoUrl: string;
  /** Branch name, tag, or commit SHA. */
  ref: string;
  /** Path of the build context inside the repo. Default: repo root. */
  contextDir?: string | null;
  /** Dockerfile path relative to the context. Default: Dockerfile. */
  dockerfile?: string | null;
}

export interface BuildResult {
  /** Fully qualified image tag that now exists on the host. */
  image: string;
  /** Resolved commit SHA for the requested ref. */
  sha: string;
  /** Tail of the build output, stored with the deployment for debugging. */
  log: string;
}

/**
 * A Builder turns (repo, ref) into an image that exists on the target host.
 * GitOnHostBuilder clones and builds on the server itself. A RegistryBuilder
 * that pulls CI-built images by tag can implement this same interface later.
 */
export interface Builder {
  id: string;
  build(t: Transport, spec: BuildSpec): Promise<BuildResult>;
}
