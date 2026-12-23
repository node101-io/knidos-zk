# knidos-zk

Zero-knowledge proof pipeline for verifying Hyperliquid perpetuals trading data. Combines zkTLS attestation, Noir circuit proving, and on-chain verification via zkVerify.

## Prerequisites

- **Node.js** >= 24
- **pnpm** (pinned via `corepack`, see Setup)
- **nargo** v1.0.0-beta.6 (Noir compiler)
- **bb** v0.84.0 (native Barretenberg CLI)
- **jq** (required by `bb` for `bytes_and_fields` output format)
- **Redis** (used as the job queue / cache backend)

### Installing nargo & bb

```bash
curl -L https://raw.githubusercontent.com/noir-lang/noirup/main/install | bash
noirup -v 1.0.0-beta.6

curl -L https://raw.githubusercontent.com/AztecProtocol/aztec-packages/refs/heads/next/barretenberg/bbup/install | bash
bbup -v 0.84.0
```

Verify installation:

```bash
nargo --version   # 1.0.0-beta.6
bb --version      # 0.84.0
```

By default the app expects the native prover at `~/.bb/bb`. You can override that with `BB_PATH`.

## Setup

```bash
corepack enable
pnpm install
```

`corepack enable` activates the pnpm version pinned in `package.json` (`packageManager` field). Only needed once per machine.

`postinstall` will automatically init the `noir_json_parser` submodule and apply the local patch from `patches/`.

Copy the environment template and fill in the required values:

```bash
cp .env.example .env
```

The runtime expects `HYPERLIQUID_USER_ADDRESS` in `.env`; Hyperliquid's `POST /info` endpoint is public, so there is no API key or secret. The scheduler runs on a configurable interval (default every 60 minutes via `ZKTLS_WINDOW_MINUTES`) and always proofs the previous full window. `userFillsByTime` returns every coin the account traded in the window in a single response, and the proof commits to that whole body, so each window is exactly one task and one proof. Windows must divide one day evenly, so both hourly (`60`) and six-hour (`360`) schedules are supported. The internal proof type for that flow is `hyperliquid-fills`.

Because the account is named by its address in the request body rather than by an API key, both commitments the circuit checks are salted, using `SHA256_WITH_SALT` on the Primus attestor side: `sha256(address || addressSalt)` ties the proof to the account without publishing the address, and `sha256(body || fillsSalt)` commits to the response. The fills commitment has to be salted too — Hyperliquid's data is public, so an unsalted `sha256(body)` could be matched against candidate addresses by replaying the same `userFillsByTime` request, which would reveal whose proof it is. The salts live only on the SDK instance that ran the attestation and are checkpointed on the task; the address itself never leaves the circuit's private inputs.

Who can see the trading address: nobody but this node. The attestation runs in `mpctls` mode, so the Primus attestor never sees the request in the clear; on chain the Primus task record stores the request with an empty body and header (`attUrlOptimization`), and the only values it carries are the two salted commitments; the zkVerify proof exposes those same commitments plus the window bounds. Keep `PRIMUS_USER_ADDRESS` (the wallet that pays for attestations, public on chain as the task submitter) separate from `HYPERLIQUID_USER_ADDRESS`, or the two are trivially linked.

Capacity note: a window can hold at most **16 fills**. The binding limit is the Noir JSON parser's token budget (`JSON8kb`, 1024 tokens; a Hyperliquid fill spends ~60), which is hit before the 8 KB byte buffer — measured with real mainnet fills: 16 parse, 17 fail with `MaxNumTokens limit exceeded`. The zkTLS worker fetches the window once before buying a Primus attestation and fails the task permanently if it is over either limit, so an unprovable window costs no gas; a window the circuit rejects for any other reason (for example the PnL threshold) fails at the noir stage without retries. Shortening `ZKTLS_WINDOW_MINUTES` is the lever if windows overflow.

`zkTLS` uses Primus-aware backpressure. The runtime defers tasks when Primus capacity is constrained and reclaims fees from timed-out tasks only when the backlog justifies the settlement gas.

The attestation itself runs in a child process (`primus/attest-child.ts`) with a hard timeout. A hung MPC session or a native addon that exits the process therefore costs one attempt, not the daemon: the task is deferred as `primus_attestor_unresponsive` for 5 minutes, and that wait does not count toward the defer cap, so an outage never fails a window. The SDK's own 2-minute attestation timeout (`00002`), which is how a dead attestor usually shows up, is handled the same way. The on-chain submit stays checkpointed, so a retry within the 15-minute task timeout costs no gas; with more than about 7 windows waiting on the single worker, each retry comes too late for that and pays for a new submit.

Task errors the attestor reports are retried every minute, up to the defer cap: `-10104` (the attestor has not seen the submit on chain yet) keeps the submit, while `-10101`, `-10103` and `-10111` (already completed, out of attempts, or past 15 minutes) drop it so the next run submits again. The SDK's `00000` error ("Too many requests", really "the addon could not start an attestation") is deferred on a flat delay rather than treated as rate limiting.

For Base Sepolia reliability, keep `RPC_URL` as the primary endpoint and optionally set `RPC_FALLBACK_URLS` to a comma-separated list of secondary RPCs. Read-only JSON-RPC calls will fail over across that list on transient 429/5xx or transport errors; `eth_sendRawTransaction` stays pinned to the primary endpoint.

Production logs go to `stdout` as JSON (one object per line) so they stay `jq`-filterable:

```bash
# raw JSON
docker compose logs -f node

# pretty (human) view without touching the env — pipe the JSON back through the
# pino-pretty binary that already ships inside the container (no host tooling)
docker compose logs -f node | docker compose exec -T node packages/zk-node/node_modules/.bin/pino-pretty

# filter to one pipeline's task attempts (workerLabel is one of: zkTLS, noir, zkVerify)
docker compose logs node | jq -R 'fromjson? | select(.workerLabel=="zkTLS")'
```

The pretty pipe keeps the on-disk logs as JSON (so `jq` still works) and only prettifies what you're reading right now. On a machine that has the workspace checked out with deps installed (e.g. local dev), `pnpm logs:pretty` is a shortcut for that same command. To make the daemon emit the colorized stream permanently instead, set `LOG_FORMAT=pretty` (`pino-pretty` is a runtime dependency, so it ships in the image; no host-side tooling or `npx`). `LOG_FORMAT` defaults to `json` (except `pretty` in local development); `LOG_FORMAT=json` forces JSON anywhere.

## Repository layout

This is a pnpm workspace.

- `packages/zk-node/` — the daemon (`src/app.ts`) and HTTP API (`src/server.ts`) that together make up the proof pipeline. The package owns dependencies, the TypeScript build, lint, and tests.
- `packages/testnet-challenge/` — the testnet challenge: a Hono API (`src/api/`, served via `Dockerfile.api`) plus an end-user CLI (`src/cli/`) that ships as a multi-arch Docker image. End-users `docker run` the CLI; it walks them through SIWE wallet-connect, displays the circuit's verification key, and grades a hardcoded set of records they verify on-chain.
- `circuit/`, `noir_json_parser/`, `patches/` — Noir toolchain assets shared across packages; stay at the repo root.
- `.env` lives at the repo root and is consumed by `docker compose` and by all runtime/dev scripts (which are defined in the root `package.json` and run with the repo root as cwd).

Run everything from the repo root. `pnpm node`, `pnpm dev:node`, `pnpm queue:status`, etc. are defined at the root and reach into `packages/zk-node/`. `pnpm build`, `pnpm lint`, and `pnpm test` delegate via `pnpm --filter zk-node ...`.

To add a new package, create `packages/<name>/` with its own `package.json` and `tsconfig.json` extending `tsconfig.base.json`; the workspace glob (`packages/*`) picks it up automatically.

## Build & Run

```bash
pnpm build
pnpm node
```

For development with watch mode:

```bash
pnpm dev:node
```

The Noir proving worker count defaults to `1` and can be overridden with `NOIR_PROVING_SLOT_COUNT`.

## Production deployment (Docker Compose)

Production runs plain `docker compose` on a single host. The application services are
`node` (daemon), `server` (HTTP), and `success-monitor`; local Redis stores queues and
Apprise delivers notifications. MongoDB is external (Atlas).
`nargo`, `bb`, Node, and pnpm are baked into the application image; `docker` (with the
compose plugin) is the only host prerequisite.

A `server` restart during deploy causes a brief (~20s) `connection refused` window on port 3000 — acceptable because the HTTP surface is a read-only verification API and clients retry. The `node` daemon has a ~30–90s Noir warmup on restart, but it has no inbound traffic so clients don't see it.

### First-time deploy

```bash
git clone <repo> /root/knidos-zk && cd /root/knidos-zk
git submodule update --init

cp .env.example .env   # fill in Atlas MONGO_URI, Primus keys, etc.

docker compose up -d --build                           # build image + start stack
docker compose ps                                      # should show redis/node/server/success-monitor running
```

Make sure the server's public IP is whitelisted in Atlas Network Access.

### Success notifications

`success-monitor` checks pipeline success counts when it starts and once every hour
after that. Its policy follows the scheduler configuration: the lookback is twice
`ZKTLS_WINDOW_MINUTES`, and the minimum success count for each pipeline is one, since a
window is a single proof. It sends a notification through Apprise when a pipeline drops
below the threshold, a reminder every 24 hours while any pipeline is still down, and one
message when all of them are healthy again. Every check is logged. What was already
reported is kept in memory, so restarting the monitor during an outage repeats the alert.

With a 360-minute window, this means at least 1 success per pipeline in the rolling
12-hour window. Switching the scheduler window automatically updates the monitoring
window on the next monitor restart.

The same hourly check reads the balance of the Primus wallet (`PRIMUS_USER_ADDRESS`),
which pays for every zkTLS submit: once it is empty, waiting windows fail. It alerts below
0.02 ETH and reports the recovery at 0.025 ETH, tracked separately from the pipelines. If
the RPC does not answer, the check is only logged.

The monitor uses the existing Apprise deployment. Configure its exact notify endpoint
in the gitignored `.env`. If Apprise stores the mail destination under a key, include
that key in the path:

```bash
APPRISE_NOTIFY_URL="https://your-apprise.example/notify/knidos-alerts"
APPRISE_USERNAME="reverse-proxy-user"
APPRISE_PASSWORD="reverse-proxy-password"
```

Configure the Telegram destination in Apprise, then recreate the monitor:

```bash
docker compose up -d --force-recreate success-monitor
```

### Updating after a code change

```bash
cd /root/knidos-zk
git pull
git submodule update --init   # only if submodule changed

docker compose up -d --build  # rebuild image + recreate changed services
```

Compose rebuilds the image, then recreates containers whose image digest changed. The `server` container is stopped and replaced (~20s `start_period` before the healthcheck flips back to `healthy`); clients see a brief window of `connection refused`. The `node` daemon restarts and burns its Noir warmup again (~30–90s), invisible to clients.

To update a single service without touching the others:

```bash
docker compose up -d --build --force-recreate --no-deps server   # or: node
```

`server` and `node` share `knidos-zk:latest` (built from the same Dockerfile), so the `--build` step rebuilds the image once; `--no-deps` keeps the other containers running on their existing image instance; `--force-recreate` ensures the target picks up the new image.

### Rollback

```bash
git checkout <previous-sha>
docker compose up -d --build
```

### Operational commands

```bash
docker compose ps                                      # service status + health
docker compose logs -f node                            # daemon logs (wide events)
docker compose logs -f server                          # HTTP server logs
docker compose logs --since 1h node | jq -R 'fromjson? | select(.event=="task.attempt")'
docker compose restart node                            # restart single service (no rebuild)
docker compose down                                    # tear down stack (keeps volumes)
```

Docker engine is enabled on boot (`systemctl enable docker`). With `restart: unless-stopped` on every service, containers come back automatically after host reboot or crash — no PM2 or dedicated systemd unit required.

## Testnet Challenge

A separate, decoupled package (`packages/testnet-challenge/`) consisting of two pieces:

- **Backend API** (`src/api/`, deployed via `docker compose` on the same host) — accepts SIWE-signed submissions, scores them against the deterministic corruption mask, and persists completed addresses to MongoDB.
- **End-user CLI** (`src/cli/`, distributed as `ghcr.io/node101-io/knidos-challenge:latest`) — runs on the user's machine; ships with the verification key pre-derived at image build time (bb's ultra_honk derivation peaks at ~6 GB RAM and is too heavy to push onto the end user's Docker Desktop), then presents 5 records for the user to verify against zkVerify on-chain and submits answers.

### Endpoints

- `GET  /api/health` — liveness
- `POST /api/submit` — `{ message, signature, answers[] }` → SIWE verify, score, upsert into `completed_addresses` on 5/5
- `GET  /api/completed?cursor=<id>` — paginated list of completed addresses for the knidos.xyz site to poll and sync. Returns `{ data: [{ address, completed_at }], next_cursor }`.

### Backend deploy

The API has no toolchain (no `bb`, no `nargo`, no `circuit.json`) — it ships from `packages/testnet-challenge/Dockerfile.api` as a minimal Node + Hono image. MongoDB is shared with `zk-node` (Atlas in production, reads `MONGO_URI` from `.env`).

First-time:

```bash
docker compose up -d --build challenge-api
docker compose ps challenge-api
curl -fsS http://localhost:3001/api/health
```

Updates after a code change:

```bash
git pull
docker compose up -d --build --no-deps challenge-api
```

The service exposes `:3001` on the host. Point `knidos.node101.io/challenge/*` at it via nginx (handled outside this repo).

### CLI image publish

`.github/workflows/testnet-challenge-cli-image.yml` builds + pushes the multi-arch image (`linux/amd64`, `linux/arm64`) to `ghcr.io/node101-io/knidos-challenge` with `latest` + short-SHA tags. The workflow is **manual-only** (`workflow_dispatch`) — GitHub Actions doesn't run it on every push. Trigger it whenever you want a new image to ship:

```bash
gh workflow run testnet-challenge-cli-image.yml
```

(or via the GitHub UI: Actions → "testnet-challenge-cli image" → Run workflow.)

amd64 and arm64 build in parallel on their own native runners (`ubuntu-latest` and `ubuntu-24.04-arm`) — no QEMU emulation. The `vk-warmup` stage runs `nargo compile` + `bb write_vk` once per arch (~3 min, ~6 GB peak RAM — needs the GHA runner's headroom, won't fit on a default Docker Desktop). Final image is ~140 MB. A `merge` job stitches both single-arch images into a multi-arch manifest list. Uses the built-in `GITHUB_TOKEN` — no PAT or local docker login needed.

End-users only need Docker installed; no clone, no toolchain:

```bash
docker run --rm -it --pull=always -p 7878:7878 ghcr.io/node101-io/knidos-challenge:latest
```

- `--pull=always` makes Docker check GHCR for an updated digest on every run and pull only the changed layers (a quick HEAD request when the image is already current). Without it, `docker run` happily reuses a stale local copy of `latest` even after we ship a new image.
- `-p 7878:7878` forwards the CLI's local web server (used for the SIWE wallet-connect flow) onto the host so the user can open the URL in their browser. The port is hard-coded in the image (via `ENV KNIDOS_PORT` and `EXPOSE 7878`) so the same number appears on both sides of the colon.

### Refreshing the bundled records

`src/data/records.json` is committed and frozen at image build time. To resample 5 fresh records that share the latest VK on zkverify:

```bash
pnpm --filter testnet-challenge snapshot-records
git commit -am "chore(challenge): refresh records snapshot"
```

The script connects to the prod MongoDB via `MONGO_URI` in `.env.prod`, picks the most recent task's `vkHash`, then samples up to 5 records under that vkHash — preferring distinct `fillsCommitment` pairs, padding with additional records from the same pool if there aren't enough distinct ones.

### Deriving the VK from source

```bash
scripts/verify-vk.sh
```

Asserts `nargo`/`bb` versions match the Dockerfile pins, runs `nargo compile` + `bb write_vk`, prints the resulting `0x<sha256>` (matches zkverify's `statementHash`). Output lands at `circuit/target/vk`.

## Lint & Format

```bash
pnpm lint
pnpm format
```

## Tests

```bash
pnpm build       # type-checks the package via tsc
pnpm test
```

`pnpm test` runs circuit compilation, proof generation and local verification. It uses the same runtime env contract, so the required Hyperliquid, Primus and zkVerify variables must be present before running it.

## Scripts

```bash
# Retry all failed tasks (resets them to PENDING with a fresh defer budget)
pnpm tasks:retry

# Retry only specific pipeline types
pnpm tasks:retry --type=zkTLS
pnpm tasks:retry --type=zkTLS,noir

# Retry only windows that start at or after a given time. Retries always prove
# the currently configured account, so use this after HYPERLIQUID_USER_ADDRESS changes.
pnpm tasks:retry --type=zkTLS --since=2026-11-06T10:00:00Z

# Dev-only: keep the newest 3 zkTLS scheduler waves and prune older
# zkTLS tasks only when status is PENDING or QUEUED.
pnpm tasks:prune-waves
pnpm tasks:prune-waves --apply
pnpm tasks:prune-waves --keep-waves=5 --apply

# Show queue + task status across pipelines (PENDING, QUEUED, RUNNING, DEFERRED, ...)
pnpm queue:status

# Diagnostic: on-chain Primus state for the submitter address
# (maxUnsettledTaskCount, timedOut tasks, oldest submittedAt, etc.)
pnpm primus:status

# Reclaim locked ETH from timed-out Primus tasks. No-ops (reverts) if
# no task has passed its timeout — check `primus:status` first.
pnpm primus:reclaim

# Bridge ETH from Ethereum Sepolia to Base Sepolia for the submitter
# wallet. Requires Sepolia ETH on the wallet (PRIMUS_PRIVATE_KEY).
# See the script header for faucet links.
pnpm primus:bridge             # defaults to 0.05 ETH
pnpm primus:bridge 0.1         # custom amount
```
