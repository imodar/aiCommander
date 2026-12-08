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

## Observation and incidents

Commander watches the existing agent factory from the server, independent of any browser
(`apps/server/src/observe/`). Every `AICOMMANDER_OBSERVE_SECONDS` (default 30, `0` turns it off) it
reads, for each project that is not archived: the Direct sessions and their last screen lines, the
dispatcher's queue and its last wake checks, the agent identities, the GLM lane's files, the host
bridge (when one is configured) and, at most every `AICOMMANDER_OBSERVE_GITHUB_MINUTES` (default 10,
`0` = never), the project's open PRs and their check runs (only when the project has a GitHub client).
It only observes and reports: it never schedules product work (the orchestrator, Team Lead and GLM
lane own dispatch), never types into a session, and the only messages it sends are incident notices.

Every value carries its source and when it was observed. Terminal text and file timestamps (worktree
creation, `FETCH_HEAD`, `.outcome` files) are `inferred`; anything not observed stays `null` /
`unknown` and is never shown as idle, healthy or done. Samples are not stored: only the last value and
a few aggregates per agent live in memory. Container logs stay off.

The same loop runs the Agent Channel auto-connect and the auto-memory move that `GET .../live` used
to start as a side effect (only with `AICOMMANDER_DIRECT_AUTOCONNECT` on and AI actions not paused).
`GET .../live` is now read-only; `POST /api/direct/projects/:pid/channel/reconcile` does it on request.

The Factory Control Tower (`docs/TOWER.md`) shows these incidents next to PRs, tasks, agents and
the GLM lane's capacity. It raises no incidents of its own.

### Endpoints (owner only, read-only)

| Route | |
|---|---|
| `GET /api/observe/projects/:pid/agents` | agents that actually run: sessions, GLM rounds at work, the GLM lane service. Name, role (GLM rounds), parent (GLM rounds), runtime, account, where it runs, task/branch/PR/SHA where observable, `startedAt`/`elapsedMs`, `lastHeartbeatAt` (seen present and readable), `lastActivityAt` (screen or messages changed), `lastProgressAt` (an action it reported in progress/done, a GLM commit), current wait reason and who can end it, evidence with source, time and confidence, and the snapshot's freshness. Agent files (`.claude/agents`) are listed apart under `definitions`, never as running |
| `GET /api/observe/projects/:pid/incidents` | open incidents, recently resolved ones, host incidents, and per rule its coverage (`observed`, `partial: ...` or `not observable: ...`) |
| `GET /api/observe/projects/:pid/metrics` | message delivery latency (submitted → read by the receiver, → replied) from the journal; recovery time (incident open → resolved, by rule); CI wait of PR heads (sampled); GLM queue wait and round time (file times); everything else listed under `notObservable` |

### Incidents

Deterministic rules, no model call. Each incident has a stable id (hash of rule, project and subject),
an evidence list (source, observedAt, value, confidence), scope, impact, the responsible actor, the
only follow-up Commander may take (`none`, `notify_responsible_agent`, `owner_decision`), its attempts,
`firstSeen` / `lastSeen` / `resolvedAt` and the evidence it was resolved on. An incident is resolved only
on positive evidence that the condition is gone; one whose subject could not be evaluated stays open
and, after 3 days unseen, is closed as `unobservable` (outcome unknown, not counted as a recovery).

| Rule | Fires when | Responsible, next action | Threshold |
|---|---|---|---|
| `message-queued` | messages to an agent unread longer than the threshold, or woken N times without a read (messages held by the owner's HOLD/STOP/pause are left out) | owner, `owner_decision`; the receiver itself (`none`) when it is only busy | `AICOMMANDER_OBSERVE_QUEUE_MINUTES` 15, `AICOMMANDER_OBSERVE_MAX_WAKES` 3 |
| `blocked-prompt` | a session shows a permission prompt or dialog continuously longer than the threshold | owner, `owner_decision` | `AICOMMANDER_OBSERVE_PROMPT_MINUTES` 1 (push to the phone opens the "needs you" window) |
| `runtime-down` | a shell runs in the pane or the session is gone, while it has unread messages or open requested actions | owner (restart is owner-authorized), `owner_decision` | `AICOMMANDER_OBSERVE_DOWN_MINUTES` 2 |
| `glm-idle-with-work` | the GLM lane is alive and not paused, below its daily cap, requests wait in `.doc/requests/code` and no round is at work | `tl`, `notify_responsible_agent` (Commander never starts a round) | `AICOMMANDER_OBSERVE_GLM_IDLE_MINUTES` 20 |
| `result-waiting` | GLM `.outcome` files newer than tl's last observed activity; a request whose receiver replied but never reported on the action | `tl` / the receiver, `notify_responsible_agent` | `AICOMMANDER_OBSERVE_RESULT_MINUTES` 30 |
| `lost-heartbeat` | an agent bound as active whose screen cannot be read longer than the threshold while it has open requested actions; the GLM lane's heartbeat lost with rounds at work | owner, `owner_decision` | `AICOMMANDER_OBSERVE_HEARTBEAT_MINUTES` 10 |
| `host-pressure` | host bridge metrics (not stale): disk or memory used, or load per core, at or over the threshold | owner, `owner_decision` | `AICOMMANDER_OBSERVE_DISK_PERCENT` 90, `..._MEM_PERCENT` 90, `..._LOAD_PER_CORE` 2 |
| `account-limit` | the screen shows Claude Code's own usage-limit or sign-in error (the line is quoted); a network error, overload or timeout does not count | owner (switching accounts), `owner_decision` | none |
| `inbox-tools-hidden` | a running session started with `--agent X` whose definition's `tools:` line (as last imported) does not allow `mcp__commander__check_inbox` / `reply_to_message`: it is connected, yet cannot read or answer a message. Read from the session's launch arguments (only `--agent`) at most every 10 minutes per runtime; Commander never edits the definition | owner (the project's definition, then a restart), `owner_decision` | none |
| `urgent-unread` | a critical or high message its receiver has not read within the urgent target (messages held by the owner's controls are left out); the receiver's communication health is in the evidence | owner, `owner_decision` (and a push to the owner's devices) | `AICOMMANDER_OBSERVE_URGENT_ACK_SECONDS` 60 |
| `action-stalled` | a requested action accepted and not started, or in progress without an update for twice the threshold | the receiver, `notify_responsible_agent` (asked to report with `update_action`) | `AICOMMANDER_OBSERVE_PROGRESS_MINUTES` 30 |
| `communication-broken` | an agent whose communication health is broken or not connected while messages wait for it (a definition that hides the tools is `inbox-tools-hidden`) | owner, `owner_decision` | none |
| `pr-gate-waiting` | never fires yet: see below | | |

Actions: a notice to an agent goes through the shared dispatcher as the service sender
`commander-observer`, kind `message`, with the idempotency key `obs-<incident>-<episode>-<attempt>`;
at most `AICOMMANDER_OBSERVE_NOTIFY_MAX` (3) attempts, `AICOMMANDER_OBSERVE_NOTIFY_COOLDOWN_MINUTES`
(30) apart; once used up, the incident escalates to the owner. A responsible agent that does not exist
in the project makes it `owner_decision`. Under STOP no agent is notified; under HOLD only the owner;
while AI actions are paused no agent either (the incident records why). The owner is notified at most
once per unchanged incident state (a hash of rule, subject, responsible actor, action, escalation,
suppression and the rule's state). There is no push channel yet: an owner notification marks the
incident (`ownerNotifiedAt`) and refreshes the project's live views.

Storage: `system/observe/incidents.json` (one writer, keyed mutex). Open incidents are always kept;
resolved ones for `AICOMMANDER_OBSERVE_RETAIN_DAYS` (14), at most 500; recovery times for the same
window, at most 2000.

### Not observable yet

- PR gate: Commander reads open PRs and their check runs, not branch protection, required checks or
  review state, so a PR is never judged ready for its gate (merge eligibility is never inferred from
  green CI alone). Review wait and gate wait are therefore not measured.
- Whether the backlog holds eligible work for the GLM lane, or its prerequisites are ready: that is in
  the orchestrator's plan. Only requests already written to the lane's folder are seen.
- A Claude Code session's model, branch, PR, task and parent (its folder may be in a container); the
  subagents a session starts with its own Agent tool.
- Past concurrency (no samples are kept), approval and capacity waits, tokens and cost.
- tl's activity is inferred from its screen changing and its own journal events; before the first
  change is seen it is unknown, and GLM outcomes are then not judged as waiting.

## Thresholds per project and per agent

The environment variables above are the defaults. The owner sets a project's own values, and per agent the four that concern its messages (urgent read, any read, wakes, start of an accepted request), on Live Operations → Agents and communication → Watchdog thresholds (`GET/PUT /api/observe/projects/:pid/thresholds`, stored in `settings/observe-thresholds.json`). The watchdog uses them from its next pass; an empty value falls back to the default. Messages held by the owner's HOLD, FREEZE, STOP or pause never count against an agent.

## Communication dashboard and message timeline

Live Operations shows, per running agent: its runtime state, whether it can read its inbox (verified / not confirmed / cannot read / not connected, with the reason), unread messages, requests read but not started, actions in flight, its last read, its median read time and when it was last seen; and the GLM lane's lanes, active and idle, what runs, what waits, results waiting for the Team Lead, today's done and not-done rounds, throughput, and why capacity is idle (paused, heartbeat lost, daily cap, nothing sent to it). Each message in the project's Messages box opens its timeline: stored, every wake attempt and result, every hook notice, the receiver's own read, its replies and action reports, a close, and why it waits now. The same timeline is in `get_message_status` for an advisor.

