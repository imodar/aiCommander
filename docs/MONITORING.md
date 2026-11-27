# Read-only server and Docker monitoring

Status: implemented and tested. The bridge has been run as a hardened container against a real Docker engine. It is not yet mounted into the backend HTTP server, which is a separate workstream; see "Wiring into the backend".

## Trust boundary

```text
 browser ──HTTPS──▶ backend (owner auth) ──unix socket + bearer token──▶ hostbridge ──▶ /var/run/docker.sock (GET only)
                    @aicommander/monitoring                              @aicommander/hostbridge     host /proc, statfs (read-only)
```

- Only `hostbridge` sees the Docker socket and the host's `/proc`. The backend, frontend and agent containers never do.
- The bridge has no generic proxy. `DockerClient` only issues `GET` to `/_ping`, `/version`, `/info`, `/containers/json?all=1`, `/containers/<64-hex>/json`, `/containers/<64-hex>/stats?stream=false` and `/containers/<64-hex>/logs?...`. Tests assert that nothing else reaches the engine.
- Mounting `docker.sock` with `:ro` does **not** make the Docker API read-only. The bridge's allowlist does that. Anyone who can change the bridge code or its container can still reach the full API, so treat the bridge image and host as owner-only.
- Recommended container: `network_mode: none`, `read_only`, `cap_drop: ALL`, `no-new-privileges`, pid and memory limits. It is reachable only through a unix socket (mode 0660, one group) in a shared volume. See `deploy/compose.monitoring.yaml`.
- Auth: a shared bearer token of at least 32 characters, read from a file (it must not be world-readable). It is compared with a constant-time check, and requests without it get 401.
- Data minimisation at the source: no environment variables, command lines, bind-mount host paths or arbitrary labels leave the bridge. Only the `com.docker.compose.project`/`.service` and `aicommander.project` labels pass through.
- Logs are **off by default** (`BRIDGE_LOGS=on` enables them), and the owner has decided to keep them off. When on, they are capped at 1000 lines and 2 MiB, ANSI and control characters are stripped, and common credential shapes are redacted. Each line is cut to 8 KiB before redaction, and every pattern is bounded so matching stays linear (tested with adversarial 100 KB lines). Redaction is best effort and does not guarantee that no secret gets through, which is why logs are opt-in.

## What is measured

Host (procfs): CPU busy, iowait and steal % over the sampling window, logical cores, load 1/5/15, memory total and available, swap, PSI pressure, OOM kills since boot, process count, `statfs` for the configured mount points, and per-interface counters and rates. Interfaces are read from PID 1's network namespace, so they work when the bridge has no network. Virtual interfaces (veth, docker0, br-…) are excluded so traffic is not double counted.

Docker: engine version, info counts, containers (state, health, status, ports, compose labels), and per-container detail with limits, restarts, exit code, OOM, networks, named volumes and a live stats sample. Compose stacks are derived from labels.

Rules: every metric is nullable, and `null` means "not observed", never 0. CPU usage is null on the first sample. Container CPU is a share of the whole host (0–100), not the per-core figure `docker stats` shows. Without a configured limit, `memoryLimitBytes` is null; the engine's "limit" is host RAM and is not reported as a container limit.

## Backend API (`@aicommander/monitoring`)

`InfraMonitor` polls each configured bridge every 10 s. `handleInfraRequest(monitor, method, url)` serves the routes below and returns `null` for paths it does not own. Every body is `Observed<T>`.

| Route | Body |
|---|---|
| `GET /api/infra/servers` | `ServerSummary[]` |
| `GET /api/infra/servers/:serverId/metrics` | `HostMetrics` |
| `GET /api/infra/servers/:serverId/docker` | `DockerEngineInfo` |
| `GET /api/infra/containers?serverId=` | `ContainerSummary[]` |
| `GET /api/infra/stacks?serverId=` | `ComposeStack[]` |
| `GET /api/infra/servers/:serverId/containers/:containerId` | `ContainerDetail` (live, about 2 s) |
| `GET /api/infra/servers/:serverId/containers/:containerId/logs?tail=1..1000` | `ContainerLogs` |

How `Observed` behaves for these routes:
- Before the first poll: `data: null`, `freshness: unknown`, `capability: unknown`.
- After a successful poll: `confidence: verified`, and freshness is `live` up to 2 intervals, then `fresh` up to 6, then `stale`.
- When a poll fails, the last value is kept, marked `stale`, and the error is attached. This includes the case where the bridge is up but Docker is not reachable: the cached containers turn `stale`, with `capability: unknown` and an `unavailable` error.
- `capability: unsupported` appears only when the bridge says the feature is not configured on it (for example, no Docker socket).
- When the bridge reports logs as off, the logs route returns `capability: disabled`.
- Any non-GET request gets 405.

Live events (`monitor.on("event", …)`, typed `InfraLiveEvent`) are `infra.server.reachability`, `infra.server.metrics` and `infra.container.changed` (added, removed, state or health). They are telemetry and are not written to the durable project event log.

## Wiring into the backend

```ts
import { InfraMonitor, handleInfraRequest, loadInfraConfig } from "@aicommander/monitoring";
const monitor = new InfraMonitor({ servers: await loadInfraConfig(process.env.AICOMMANDER_INFRA_CONFIG!) });
monitor.start();
// inside the authenticated request handler:
const r = await handleInfraRequest(monitor, req.method, new URL(req.url, "http://x"));
if (r) return send(r.status, r.body);
// SSE: monitor.on("event", (e) => sse.broadcast(e.type, e));
```

These routes do no authentication themselves. Mount them only behind owner authentication.

## Running it

From the repository root (Compose resolves the fragment's relative paths against the project directory, which is the repository root):

```sh
mkdir -p secrets && head -c 32 /dev/urandom | base64 > secrets/bridge_token
sudo chown 0:1000 secrets/bridge_token && sudo chmod 640 secrets/bridge_token   # 1000 = backend gid (BACKEND_GID)
docker compose -f compose.yaml -f deploy/compose.monitoring.yaml up -d hostbridge
# or the bridge alone:
docker compose --project-directory . -f deploy/compose.monitoring.yaml up -d hostbridge
```

Because the bridge drops all capabilities, even root inside it cannot bypass file permissions or change a file's group to one it is not in. So `group_add` gives it the backend's group, and the token is `root:<backend gid> 0640`, readable by the bridge as owner and by the backend through the group. If either is wrong, the bridge exits at startup with a message saying what to change.

To run the bridge directly on a host instead of in a container: `BRIDGE_SERVER_ID=main BRIDGE_TOKEN_FILE=… npm -w @aicommander/hostbridge start`. The configuration variables are listed in `packages/hostbridge/src/main.ts`.

## Limitations

- One host per bridge. To monitor another server, run a bridge on it, then expose its socket to the backend through an SSH-forwarded unix socket or a TLS-terminated TCP listener on a private network. `ssh` transport is reserved in the contract but not implemented.
- Metrics are kept in memory only. Persisting the 48 h raw and 90 d aggregate time series in the file store is not done yet.
- No cgroup-level host throttling stats and no runner capacity yet.
- Host CPU uses `/proc/stat`. Inside a VM, steal time is reported when the hypervisor exposes it.

## Several servers, managed from the UI

The Servers & Docker page lists every monitored server and lets the owner add or remove servers without editing files (`GET/POST /api/monitoring/servers`, `DELETE /api/monitoring/servers/:id`, owner only). Servers from `AICOMMANDER_INFRA_CONFIG` are still loaded and are shown as "config file"; they are managed only in that file.

Adding a server is kept safe this way:
- Each server runs its own host bridge. Commander only sends it GETs, so nothing on the server can be started, stopped or changed from Commander.
- The address is `unix:/path/to/bridge.sock` or `tcp:<ip>:<port>` with a loopback, private (10/8, 172.16/12, 192.168/16), CGNAT/Tailscale (100.64/10) or IPv6 ULA (fc00::/7) address. Hostnames and public addresses are refused: the bridge speaks plain HTTP with a bearer token, so a remote server is reached over WireGuard, Tailscale or an SSH tunnel. Docker's own socket is refused.
- The token (32+ characters) is checked against the bridge (`hello`) before anything is saved. Then it goes into the encrypted secret store (`monitor-<id>`) and is never returned. `settings/monitored-servers.json` holds only the id, name and address. Adding needs `AICOMMANDER_SECRETS_DIR`.
- Each add and remove is in the security log (`monitoring.server_added`, `monitoring.server_removed`).

On a remote server, run the bridge listening on its VPN address, for example `BRIDGE_LISTEN=tcp:100.101.1.2:9300` (see `packages/hostbridge/src/main.ts` for the variables), and give it a token file as above.
