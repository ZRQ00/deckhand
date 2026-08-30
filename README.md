# deckhand

A self-hosted control plane for machines you reach over SSH. Deckhand connects to your servers, discovers what is running under Docker, tails logs live, tracks uptime, shows exactly which commit each container was built from, and can deploy any branch, tag, or SHA from your repository, with instant rollback to any previous build.

No agents to install on your servers. Everything happens over a normal SSH connection.

## Quick start

Requirements on the control machine: Node 20 or newer.

```bash
cp .env.example .env      # then edit: set DECKHAND_SECRET and DECKHAND_TOKEN
npm install
npm run dev
```

Open http://localhost:3000, paste your `DECKHAND_TOKEN`, and add a host.

Requirements on each target host:

- SSH access with a private key (the user you connect as)
- The SSH user can reach `/var/run/docker.sock`, which normally means membership in the `docker` group
- `git`, `docker`, and `curl` installed (git for builds, curl for health probes)

## Managing the machine deckhand runs on

The server hosting deckhand can be one of its managed hosts. When adding a host, choose "This machine": no sshd, no loopback keypair, no stored credentials. Commands run through `/bin/sh` and the docker socket is dialed directly (`src/transports/local.ts`). The user running the deckhand process needs the same things an SSH user would: docker group membership, plus `git`, `docker`, and `curl` on the PATH.

One footgun to avoid: if deckhand itself runs as a docker container on that machine, it will discover itself, and deploying deckhand through deckhand will stop its own process halfway through the swap. Run the control plane directly (node, systemd, pm2) on a machine it manages, or simply never target its own container.

## How a deploy works

1. You pick a branch, tag, or SHA in the panel (branches and tags are listed from the GitHub API when the repo is on GitHub; any git ref can be typed by hand for other remotes).
2. Deckhand keeps a managed clone on the host under `~/.deckhand/repos/<appId>`, fetches, and checks out the requested ref.
3. `docker build` runs on the host with OCI labels baked in: `org.opencontainers.image.revision` (the commit SHA) and `org.opencontainers.image.source` (the repo URL). This is how the panel later knows which commit any container is running.
4. The current container is stopped and renamed aside. A new container is created with the identical configuration (ports, mounts, env, networks, restart policy) but the new image, then started.
5. Deckhand waits for health: the image's own HEALTHCHECK if present, survival across several checks otherwise, plus an optional HTTP probe curled from the host itself.
6. If the new container is healthy, the old one is removed but its image stays on the host. If it is not, deckhand removes the new container, renames the old one back, and starts it again. Your service returns to its previous state.

Rollback recreates the container from the image of any earlier successful deployment. Since the image already exists on the host there is no build step, which makes rollbacks near instant.

## Security model, read this before exposing it

Deckhand holds SSH keys to your servers and talks to their Docker sockets. Access to the Docker socket is root-equivalent on that machine. Treat the panel accordingly:

- Run it inside a VPN or behind a reverse proxy with TLS and additional auth. The built-in protection is a single bearer token (`DECKHAND_TOKEN`), which is deliberately simple, not deliberately sufficient.
- SSH private keys are encrypted at rest with AES-256-GCM using a key derived from `DECKHAND_SECRET`. Losing the secret means re-adding hosts. Anyone with both the database and the secret has your keys.
- The API never returns container environment variables, since those commonly hold credentials.
- Prefer a dedicated SSH user per host with the docker group and nothing else.
- Private repositories authenticate with the host's own git credentials (a deploy key in `~/.ssh` on the host, or a credential helper). Deckhand never stores repo credentials.

## Architecture

Three seams keep every concern replaceable:

```
src/core/transport.ts     Transport: exec, stream, open unix socket   (SSH today)
src/core/provider.ts      RuntimeProvider: discover, logs, stats,
                          actions, deployImage                        (Docker today)
src/core/builder.ts       Builder: (repo, ref) -> image on the host   (git-on-host today)
src/core/metrics.ts       MetricsSource: request analytics seam       (planned)
```

The Docker provider does not shell out to the docker CLI. It speaks the Docker Engine HTTP API through a unix-socket tunnel opened over SSH (`src/providers/docker/engine.ts`), so state comes back as structured JSON: exact start times, health status, mounts, labels.

Discovery groups containers by their `com.docker.compose.project` label, so compose stacks appear as one unit with their services underneath.

```
src/transports/ssh.ts         ssh2-backed Transport implementation
src/transports/local.ts       Transport for the machine deckhand runs on
src/providers/docker/         engine client + provider
src/builders/git-on-host.ts   clone, fetch, checkout, docker build with OCI labels
src/sources/github.ts         branch and tag listing for the deploy picker
src/services/                 connection pool, deploy orchestration, uptime sampler
src/api/server.ts             REST + WebSocket API, static panel hosting
src/db/                       SQLite: hosts, linked apps, deployments, uptime samples
web/                          the panel (vanilla JS, no build step)
```

## Extending it

New runtime (podman, systemd units, pm2): implement `RuntimeProvider` against a `Transport`. Podman is nearly free since it exposes a Docker-compatible socket.

New transport (local machine, k8s exec, cloud agent): implement `Transport`. Nothing above the transport knows about SSH.

New build strategy (CI-built images pulled from a registry): implement `Builder`. The deploy orchestration in `src/services/deploys.ts` only cares that a `Builder` produces an image name that exists on the host.

Request metrics (req/s, status codes): implement `MetricsSource` in `src/core/metrics.ts`. Docker cannot see HTTP requests, so the honest source is your reverse proxy's access log or an app metrics endpoint. The seam exists; a tailing nginx access log source is the natural first implementation.

## Current limits, stated plainly

- Deploys need an existing container to model configuration from. Deckhand clones the old container's full config and swaps the image; first-time provisioning of a brand new service is not implemented yet.
- Recreating a compose-managed container works and preserves network aliases, but `docker compose` may later report configuration drift for that service since the image changed outside of compose.
- Only one deploy per app runs at a time; a second request while one is in flight is rejected.
- Request-per-second metrics are not implemented yet, see the MetricsSource seam above.
- Uptime is sampled every minute per linked app by curling the probe URL from the host itself, so services bound to 127.0.0.1 are still checkable.

## Environment variables

See `.env.example`. `DECKHAND_SECRET` (key encryption) and `DECKHAND_TOKEN` (panel auth) are required. `GITHUB_TOKEN` is optional and raises API rate limits plus enables private repo ref listings. `PORT` and `DATA_DIR` are optional.
