# Operations: audit, recovery, endpoints, analytics, live

Server code: `apps/server/src/ops/`. Contracts: `packages/contracts/src/ops.ts`.
Pages: Security & Audit, Backup & Recovery, Endpoints, Analytics, Live Operations.
Nothing here is simulated: every number comes from the event logs, the
security log, an HTTP probe or the operating system, and anything that cannot
be observed is returned as `null` and shown as Unknown.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `AICOMMANDER_BACKUP_ROOT` | `<data root>-backups` | Where backups go. Created `0700`; refused if group/other can read it. |
| `AICOMMANDER_BACKUP_KEEP` | `14` | Newest backups kept; older ones are deleted after each new backup. |
| `AICOMMANDER_BACKUP_INTERVAL_HOURS` | `24` | Automatic backup interval. `0` turns the schedule off. The first automatic backup runs one minute after start when none exists. |
| `AICOMMANDER_ENDPOINT_PROBE_SECONDS` | `60` | Endpoint health poll interval. `0` probes only on demand. |
| `AICOMMANDER_MAX_PARALLEL_TASKS` | `8` | Member task sessions running at once on this server, all projects together (1-64). Each member also has its own limit on Team & tasks. |

## Security log and audit

`system/audit/security.jsonl` is an append-only, checksummed log in the same
format as the project streams. It records sign-ins (and failures, and rate
limiting), sign-outs, the emergency pause, refused writes during the pause,
backups, dry-runs, restores, storage verification, endpoint changes and
project-instruction (brain) imports, successful or failed, with document,
redaction and removed-snapshot counts. An import removes the stored document
files its new manifest no longer points at, only after that manifest is
durable.

`GET /api/audit` merges that log with every project stream, newest first,
with filters (`source`, `type` prefix, `actorKind`, `projectId`) and a
`before` cursor. Message text never appears in the audit view; only kind,
sender and size.

`GET /api/security/alerts` derives alerts from real conditions: failed
sign-ins and rate limits in the last 24 hours, the pause, a failed
verification, torn log tails at startup, quarantined files, a staged restore,
no or stale backups, operations awaiting reconciliation, recent operation or
delivery failures, endpoints that are down, and an enabled MCP endpoint.

The same response carries production-readiness checks (ids `ready.*`, shown
under "Production readiness" on the Security page): development cookies
(`AICOMMANDER_SECURE_COOKIES` off), no secret store (`AICOMMANDER_SECRETS_DIR`),
backups on the same filesystem as the data, and a non-loopback bind with
`AICOMMANDER_TRUST_PROXY` off. On localhost the development settings are
expected and shown as info; on any other address they are warnings, and
insecure cookies are critical.

## Emergency write pause

`POST /api/recovery/write-pause {paused, reason?}` (owner). While paused,
every non-GET request authenticated with a service or agent bearer token gets
`423`. Reads, live views, backups and the owner's own actions continue. The
state is stored in `system/controls/write-pause.json` and survives restarts;
an unreadable file starts the server paused. It cannot stop AI runtimes
running outside Commander. In-process code that writes for an agent must check
`ctx.writePause.paused`.

## Backups, verification and restore

- **Verify** (`POST /api/recovery/verify`) re-reads every event log and the
  security log from disk and checks line format, SHA-256, sequence and schema.
  Read-only; it never repairs.
- **Backup** (`POST /api/recovery/backups`) copies projects (with their
  steering files and work-location settings), the security log, controls, the
  endpoint registry and the owner's settings (`settings/`: account metadata,
  GitHub bindings, MCP servers, monitored servers, runtime choices) into
  `<backup root>/bkp-<UTC time>/`, holding the store's own per-project and
  per-session locks while copying, and writes `manifest.json` with a SHA-256
  per file. Secrets in the secret store and the MCP OAuth grants are not
  included, so a restore never brings back a revoked grant. Restoring a backup
  made before `settings/` was included leaves the current settings as they are.
- **Dry-run** (`POST /api/recovery/backups/:id/dry-run`) checks every checksum,
  then copies the backup to a temporary directory and opens it as a store
  (full verification and replay) to report projects, sessions and messages.
- **Restore** (`POST /api/recovery/backups/:id/restore {confirm: <id>}`) runs
  the dry-run and, if it passes, stages the restore in
  `system/controls/restore-pending.json`. It is applied the next time the
  server starts, before the store opens: the current data moves to
  `system/restore-previous/<time>/` (kept, not deleted) and the backup's files
  are copied in. `DELETE /api/recovery/restore` cancels a staged restore.
  The security log is restored too, so events between the backup and the
  restore live only in the moved-aside copy; a `restore.applied` entry is
  written after the restore.

`GET /api/recovery/checkpoints` lists checkpoint documents and operations
whose effect is unknown (intent without a result) per project.

## Endpoints and dependencies

Endpoints are registered by the owner per project (`system/endpoints.json`).
URLs must be http(s) without credentials; query values are masked in every
response. Probes are plain GETs with no cookies, no redirects followed, an
8 s timeout and the body discarded. Results: `up`, `degraded` (slower than
3 s, or a TLS certificate expiring within 14 days) or `down` with the failure
class (`dns`, `refused`, `timeout`, `tls`, `connect`, `http`). Probe history is
kept in memory (120 per endpoint), so after a restart health is Unknown until
the first probe.

Each endpoint declares what it depends on: other endpoints, containers
(`serverId/name`, state from the host bridge), servers (bridge reachability)
or external services (always Unknown). `GET /api/projects/:pid/dependencies`
returns the graph and, for every failing node, the endpoints it affects.
Reverse proxy routes are not read.

## Analytics and live

`GET /api/projects/:pid/analytics?days=` counts events, messages per day by
sender kind, sessions by status, operations by outcome with intent-to-result
durations, delivery failures, active actors and the busiest UTC hour. Runtime
concurrency, wait times, verified outcomes and token cost are listed as not
observable.

`GET /api/projects/:pid/live` returns recent events, runtime bindings, session
counts and unresolved operations. `GET /api/live` (owner) returns Commander's
own host: load, memory, disk free under the data root, the server process, the
pause state, monitored servers and recent events across projects.
