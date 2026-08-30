import { config } from '../config.js';

export interface RefList {
  branches: Array<{ name: string; sha: string }>;
  tags: Array<{ name: string }>;
}

export function parseGitHub(repoUrl: string): { owner: string; repo: string } | null {
  const https = repoUrl.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  if (https) return { owner: https[1], repo: https[2] };
  const ssh = repoUrl.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (ssh) return { owner: ssh[1], repo: ssh[2] };
  return null;
}

async function gh<T>(path: string): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'deckhand',
      ...(config.githubToken ? { Authorization: `Bearer ${config.githubToken}` } : {}),
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status} for ${path}`);
  }
  return (await res.json()) as T;
}

/**
 * Returns branches and tags for a GitHub repo so the UI can offer a picker.
 * For non-GitHub remotes this returns null and the UI falls back to a free
 * text ref input; the builder resolves any ref through git on the host, so
 * deploys work for every git remote regardless.
 */
export async function listRefs(repoUrl: string): Promise<RefList | null> {
  const gh_ = parseGitHub(repoUrl);
  if (!gh_) return null;
  const base = `/repos/${gh_.owner}/${gh_.repo}`;
  const [branches, tags] = await Promise.all([
    gh<Array<{ name: string; commit: { sha: string } }>>(`${base}/branches?per_page=100`),
    gh<Array<{ name: string }>>(`${base}/tags?per_page=50`),
  ]);
  return {
    branches: branches.map((b) => ({ name: b.name, sha: b.commit.sha })),
    tags: tags.map((t) => ({ name: t.name })),
  };
}
