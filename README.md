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

- Run it inside a VPN or behind a reverse proxy with TLS and additional auth. The built-in protection is a single panel token (`DECKHAND_TOKEN`), which is deliberately simple, not deliberately sufficient.
- Browsers send the panel token once, to sign in, and get a session cookie that page scripts can't read. Sessions end after 7 idle days, after 30 days at most, on sign-out, or when `DECKHAND_TOKEN` changes. The token is never accepted in a URL. Scripts can still send it as `Authorization: Bearer …`.
- The **account** page lists signed-in browsers and an activity log of changes (last 5,000). It never records SQL text, keys, passwords or file names.
- Apps served from the same address as deckhand (other Caddy paths) share its browser origin, so their pages could make requests as you. Only put apps you trust there.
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

## Home page

The panel opens on a home page: CPU, memory and disk meters for one host, your link groups (with a live status dot when a link names a container), a grid of compose stacks with problems first, and bookmarks. Press `/` to filter links, Enter to open the first match.

Everything on it comes from `home.yaml` in the project root. Until that file exists, `home.example.yaml` is shown. Click "Edit page" at the bottom of the home page to edit it in the browser; saving validates the YAML first and refuses anything that would break the page, then writes `home.yaml`. Updates to deckhand replace the example but never your `home.yaml`. Set `DECKHAND_HOME_FILE` to keep it somewhere else.

`GET /api/home` returns the whole page model as JSON if you want to build your own front end on it.

## Postgres

Containers running Postgres (official image or derivatives such as pgvector and postgis, detected by `PG_MAJOR` or the image name) get a **Database** tab:

- **Activity**: version, uptime, connections against `max_connections`, cache hit ratio, database sizes, and live sessions with Cancel (stop the query) and Kill (close the connection).
- **Browse**: tables per schema with estimated rows; a paged, sortable grid. Double-click a cell to edit it, add rows with a form, delete rows from the row's ✕. Editing needs a primary key: rows are addressed only by their full key, key columns themselves are not editable, generated columns are skipped, and views or tables without a key are read-only. Values over 400 characters (embeddings, big JSON) are shortened in the grid and can only be changed from SQL.
- **SQL**: run any statement against the chosen database. Read-only is on by default (`default_transaction_read_only`); every statement has a 30s timeout; results cap at 2,000 rows.
- **Backups**: `pg_dump -Fc` into `DATA_DIR/backups/<host>/<container>/`, then download, delete, or restore (`pg_restore --clean --if-exists --no-owner`, after typing the database name).

Everything runs through `docker exec` inside the database container (`psql`, `pg_dump`, `pg_restore`), connecting over its local socket as `POSTGRES_USER` (with `POSTGRES_PASSWORD` if the socket requires one). No port is opened and deckhand stores no database credentials. Commands are argv arrays rather than shell strings, identifiers are double-quoted, and values are dollar-quoted with a random tag.

## Caddy

Caddy containers (official image, detected by `CADDY_VERSION`) get a **Routes** tab:

- Every route in the Caddyfile with the upstream behind it, which container that is, and whether Caddy can actually reach it. The check runs `wget` from inside the Caddy container, so it uses the same networks and DNS Caddy does, and says why a route is broken (no such host, connection refused, not HTTP).
- Requests, 5xx rate and p95 latency per route over the last hour, read from Caddy's JSON access log. Access logs need a `log` line inside the site block; the tab offers to add it.
- An editor for the Caddyfile. Saving runs `caddy validate` first and refuses invalid files; then the previous file is kept as a version, the new one is copied in place (so a single-file bind mount like `./Caddyfile:/etc/caddy/Caddyfile` changes on the host too), and `caddy reload` runs. If Caddy rejects the reload, the previous file goes back and Caddy is reloaded again.

## Services

**services** in the top bar covers what doesn't run in Docker: systemd services, both system-wide ones and those of the user deckhand connects as (`systemctl --user`).

- Status, uptime, memory, restarts and whether each starts on boot, plus a live log (`journalctl`).
- Start, stop and restart. User services work straight away. System services need a one-time sudoers file; the page writes it out for exactly the services you watch, with no wildcards. deckhand can restart itself but not stop itself.
- Alerts when a watched service fails, stops, or keeps restarting, including one that never came back after a reboot. Stopping it from deckhand doesn't alert. deckhand can't report its own death: use something outside it for that.
- On first use it picks out the services it recognises. Reading system logs needs membership in the `adm` or `systemd-journal` group.

## Storage

**storage** in the top bar shows where disk space goes, from Docker's own accounting: images (with which are unused), build cache, stopped containers and volumes, plus which disk Docker's data directory is on. Cleanup buttons remove untagged images, unused images (always keeping the newest 3 deckhand builds per app for rollbacks), build cache, and stopped containers. Volumes hold data, so they are only deleted one at a time after typing the name. A folder scan (`du`, as the user deckhand runs as) finds space Docker doesn't know about.

## Alerts and scheduled backups

**alerts** in the top bar:

- **Channels**: ntfy (phone push), Discord webhooks, Telegram bots. URLs and tokens are encrypted at rest with `DECKHAND_SECRET` and never returned by the API.
- **Rules**: container crashed (from Docker's live event stream, so crashes that auto-restart in seconds are still caught; `docker stop`/`kill` and stops from deckhand or a deploy are ignored), restart loops, failed health checks, host unreachable, disk over a threshold, a linked app's probe failing N times, deploy or backup failures. Alerts fire once when something breaks and once when it recovers; repeats of the same alert within 10 minutes are dropped.
- **Scheduled backups**: per database, from the Postgres Backups screen: hourly, every 6 or 12 hours, daily or weekly at a time in your own time zone, keeping the newest N. A failed scheduled backup alerts. The backup folder can be moved, e.g. to `/mnt/storage/deckhand-backups`.

## Dashboard integration (gethomepage)

`GET /api/summary` returns a read-only snapshot of the fleet: host and app counts, how many apps are up or down (from the latest uptime probe), average 24h uptime, the most recent deploy, and an `items` array with one pre-formatted `label` per app. It reads only from SQLite, never SSH, so a dashboard can poll it every few seconds.

Set `DECKHAND_READ_TOKEN` and give that to the dashboard instead of `DECKHAND_TOKEN`. The read token is accepted on `GET /api/summary` and nothing else, so a leaked dashboard config cannot deploy, stop containers, or read logs.

```bash
curl -H "Authorization: Bearer $DECKHAND_READ_TOKEN" http://localhost:3000/api/summary
```

The matching gethomepage widgets live in the homepage repo's `config/services.yaml` (the "Infrastructure" group).

## Current limits, stated plainly

- Deploys need an existing container to model configuration from. Deckhand clones the old container's full config and swaps the image; first-time provisioning of a brand new service is not implemented yet.
- Recreating a compose-managed container works and preserves network aliases, but `docker compose` may later report configuration drift for that service since the image changed outside of compose.
- Only one deploy per app runs at a time; a second request while one is in flight is rejected.
- Request-per-second metrics are not implemented yet, see the MetricsSource seam above.
- Uptime is sampled every minute per linked app by curling the probe URL from the host itself, so services bound to 127.0.0.1 are still checkable.

## Environment variables

See `.env.example`. `DECKHAND_SECRET` (key encryption) and `DECKHAND_TOKEN` (panel auth) are required. `GITHUB_TOKEN` is optional and raises API rate limits plus enables private repo ref listings. `PORT` and `DATA_DIR` are optional.
