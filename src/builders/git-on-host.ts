import type { Builder, BuildResult, BuildSpec } from '../core/builder.js';
import type { Transport } from '../core/transport.js';
import { shq } from '../core/transport.js';

const CLONE_TIMEOUT = 5 * 60_000;
const BUILD_TIMEOUT = 20 * 60_000;

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
}

function tail(s: string, lines = 200): string {
  const arr = s.split('\n');
  return arr.slice(Math.max(0, arr.length - lines)).join('\n');
}

async function run(t: Transport, cmd: string, timeoutMs?: number): Promise<string> {
  const res = await t.exec(cmd, { timeoutMs });
  if (res.code !== 0) {
    throw new Error(`Command failed (${res.code}): ${cmd.slice(0, 120)}\n${tail(res.stderr || res.stdout, 40)}`);
  }
  return res.stdout;
}

/**
 * Builds on the target host itself: a managed clone lives under
 * ~/.deckhand/repos/<appId>, gets fetched, checked out at the requested ref,
 * and built with docker build. The resulting image carries OCI labels for
 * source and revision, so any container started from it can report exactly
 * which commit it is running.
 *
 * Private repos: the host's own git credentials are used (a deploy key in
 * ~/.ssh or a credential helper), the control plane never handles repo auth.
 */
export const gitOnHostBuilder: Builder = {
  id: 'git-on-host',

  async build(t, spec: BuildSpec): Promise<BuildResult> {
    const home = (await run(t, 'printf %s "$HOME"')).trim() || '/root';
    const dir = `${home}/.deckhand/repos/${spec.appId}`;

    await run(t, `mkdir -p ${shq(dir)}`);

    const hasRepo = (await t.exec(`test -d ${shq(dir + '/.git')} && echo yes || echo no`)).stdout.includes('yes');
    if (!hasRepo) {
      await run(t, `git clone ${shq(spec.repoUrl)} ${shq(dir)}`, CLONE_TIMEOUT);
    }
    await run(t, `git -C ${shq(dir)} fetch --all --tags --prune`, CLONE_TIMEOUT);

    // Resolve the ref to a commit. Branch names resolve through origin/<ref>
    // so we always build what is on the remote, not a stale local branch.
    let sha = '';
    for (const candidate of [`origin/${spec.ref}`, spec.ref]) {
      const res = await t.exec(`git -C ${shq(dir)} rev-parse --verify --quiet ${shq(candidate + '^{commit}')}`);
      if (res.code === 0 && res.stdout.trim()) {
        sha = res.stdout.trim();
        break;
      }
    }
    if (!sha) throw new Error(`Ref not found in repository: ${spec.ref}`);

    await run(t, `git -C ${shq(dir)} checkout --force --detach ${shq(sha)}`);

    const context = spec.contextDir ? `${dir}/${spec.contextDir.replace(/^\/+/, '')}` : dir;
    const dockerfileFlag = spec.dockerfile ? `-f ${shq(context + '/' + spec.dockerfile)} ` : '';
    const image = `deckhand/${slug(spec.appName)}:${sha.slice(0, 12)}`;

    const buildCmd =
      `docker build ${dockerfileFlag}-t ${shq(image)} ` +
      `--label ${shq('org.opencontainers.image.revision=' + sha)} ` +
      `--label ${shq('org.opencontainers.image.source=' + spec.repoUrl)} ` +
      `--label deckhand.built-by=deckhand ` +
      shq(context);

    const res = await t.exec(buildCmd, { timeoutMs: BUILD_TIMEOUT });
    const log = tail(`$ ${buildCmd}\n${res.stdout}\n${res.stderr}`);
    if (res.code !== 0) {
      const err = new Error(`docker build failed (exit ${res.code})`);
      (err as Error & { buildLog?: string }).buildLog = log;
      throw err;
    }

    return { image, sha, log };
  },
};
