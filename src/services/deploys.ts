import { apps, deployments, hosts, type AppRow, type DeploymentRow } from '../db/index.js';
import { getTransport } from './hosts.js';
import { dockerProvider } from '../providers/docker/index.js';
import { gitOnHostBuilder } from '../builders/git-on-host.js';
import { noteIntentionalStop, getRules } from './monitor.js';
import { notify } from './notify.js';

function alertDeployFailed(app: AppRow, ref: string, message: string) {
  if (getRules().deployFailed) void notify('bad', 'deploy', `Deploy of ${app.name} failed`, `${ref}: ${message}\nThe previous version is still running.`);
}

// One deploy at a time per app. A second request while one is running is
// rejected rather than queued, which is the safer default for production.
const inFlight = new Set<string>();

function mustApp(appId: string): AppRow {
  const app = apps.get(appId);
  if (!app) throw new Error('Unknown app');
  return app;
}

/**
 * Full deploy: resolve and build the ref on the host, then recreate the
 * container with the new image. Runs in the background; the returned
 * deployment row is the handle the UI polls.
 */
export function startDeploy(appId: string, ref: string): DeploymentRow {
  const app = mustApp(appId);
  if (inFlight.has(appId)) throw new Error('A deploy is already running for this app');
  const host = hosts.get(app.host_id);
  if (!host) throw new Error('Host for this app no longer exists');

  const dep = deployments.insert(appId, ref);
  inFlight.add(appId);
  noteIntentionalStop(host.id, app.container_name, 30 * 60_000);

  void (async () => {
    try {
      const t = await getTransport(host);
      const built = await gitOnHostBuilder.build(t, {
        appId: app.id,
        appName: app.name,
        repoUrl: app.repo_url,
        ref,
        contextDir: app.context_dir,
        dockerfile: app.dockerfile,
      });
      deployments.update(dep.id, { sha: built.sha, image: built.image, log: built.log, status: 'deploying' });

      const result = await dockerProvider.deployImage(t, app.container_name, built.image, {
        probeUrl: app.probe_url ?? undefined,
      });
      deployments.update(dep.id, {
        status: 'success',
        prev_image: result.previousImage,
        finished_at: Date.now(),
      });
    } catch (err) {
      const e = err as Error & { buildLog?: string };
      deployments.update(dep.id, {
        status: 'failed',
        error: e.message,
        ...(e.buildLog ? { log: e.buildLog } : {}),
        finished_at: Date.now(),
      });
      alertDeployFailed(app, ref, e.message);
    } finally {
      inFlight.delete(appId);
    }
  })();

  return dep;
}

/**
 * Rollback: recreate the container with the image from an earlier successful
 * deployment. No build happens; the image already exists on the host, which
 * is what makes rollbacks near instant.
 */
export function startRollback(appId: string, targetDeploymentId: string): DeploymentRow {
  const app = mustApp(appId);
  if (inFlight.has(appId)) throw new Error('A deploy is already running for this app');
  const host = hosts.get(app.host_id);
  if (!host) throw new Error('Host for this app no longer exists');

  const target = deployments.get(targetDeploymentId);
  if (!target || target.app_id !== appId) throw new Error('Unknown deployment');
  if (target.status !== 'success' || !target.image) {
    throw new Error('Can only roll back to a successful deployment');
  }

  const dep = deployments.insert(appId, `rollback to ${target.sha?.slice(0, 7) ?? target.ref}`);
  deployments.update(dep.id, { sha: target.sha, image: target.image, status: 'deploying' });
  inFlight.add(appId);
  noteIntentionalStop(host.id, app.container_name, 15 * 60_000);

  void (async () => {
    try {
      const t = await getTransport(host);
      const result = await dockerProvider.deployImage(t, app.container_name, target.image as string, {
        probeUrl: app.probe_url ?? undefined,
      });
      deployments.update(dep.id, {
        status: 'success',
        prev_image: result.previousImage,
        finished_at: Date.now(),
      });
    } catch (err) {
      deployments.update(dep.id, {
        status: 'failed',
        error: (err as Error).message,
        finished_at: Date.now(),
      });
      alertDeployFailed(app, `rollback`, (err as Error).message);
    } finally {
      inFlight.delete(appId);
    }
  })();

  return dep;
}
