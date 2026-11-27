# Deploying Commander with Docker Compose

On a VPS without Docker, use the systemd scripts instead: [DEPLOY-SERVER.md](DEPLOY-SERVER.md).

One host, two containers, built from one image (`deploy/server/Dockerfile`):

| Service | User | Mounts | Does |
|---|---|---|---|
| `commander` | `commander` (10001) | `commander-data` → `/data`, `commander-secrets` → `/secrets`, `advisor-sock` | API and web UI, the encrypted secret store, the orchestrator CLI |
| `advisor` | `advisor` (10002) | `advisor-home` → `/home/advisor`, `advisor-sock` | the advisor runner: runs only `codex` or `claude`, with its own home and sign-in |

The two share only a unix socket (`/advisor-sock/runner.sock`, mode 0660, group `advisor-sock` 10003). The advisor container cannot see `/data` or `/secrets`, and the commander container does not mount the advisor's home. Neither container has sudo, setuid or Linux capabilities (`cap_drop: ALL`, `no-new-privileges`), and both run with a read-only root filesystem. Commander's port is published on `127.0.0.1` only.

## First start

From the repository root:

```sh
cp deploy/commander.env.example deploy/commander.env
# Make the owner password hash: type the password, Enter, then Ctrl-D.
docker compose -f deploy/compose.yaml build
docker compose -f deploy/compose.yaml run --rm --no-deps -T commander node --import tsx apps/server/src/cli/hash-password.ts
# Paste it into deploy/commander.env as AICOMMANDER_OWNER_PASSWORD_HASH='scrypt$...'
# (keep the single quotes, or Compose reads each $ as a variable).
docker compose -f deploy/compose.yaml up -d
```

Open `http://127.0.0.1:8787` and sign in. Behind a Docker Hub rate limit, build with `--build-arg NODE_IMAGE=mirror.gcr.io/library/node:22-bookworm-slim`.

`deploy/commander.env` is git-ignored. It holds hashes and flags only. Tokens and API keys go in on the Accounts & Keys page, which stores them encrypted in the secrets volume.

## Sign-ins

- **Advisor (Codex or Claude):** sign in once, inside the advisor container, with the CLI's own device sign-in:
  `docker compose -f deploy/compose.yaml exec advisor codex login --device-auth`
  or `... exec advisor claude` and then `/login`. The sign-in stays in `advisor-home`. Set `AICOMMANDER_ADVISOR=codex` or `claude` in `commander.env` to turn the relay on.
- **Orchestrator and other CLI accounts:** add them on the Accounts & Keys page. Each gets a private profile under `/secrets/profiles`.
- **API keys** for the advisor (Accounts page, assigned to the advisor role) are passed to the runner per run, as the provider key variables only. Profile paths (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`) are never passed, so a CLI sign-in account on the Accounts page does not apply to the advisor container. The advisor uses its own sign-in above.

## Volumes and backups

| Volume | Holds | Back up |
|---|---|---|
| `commander-data` | projects, sessions, approvals, settings | yes |
| `commander-secrets` | `master.key`, the encrypted accounts, CLI profiles | yes, **separately** from `commander-data`, because it holds the key for the encrypted tokens |
| `advisor-home` | the advisor's own sign-in | optional; a lost sign-in means signing in again |
| `advisor-sock` | the socket only | no |

Stop Commander before a file-level copy of `commander-data`, so the writer lock and the logs are consistent.

## GitHub writes

Merge, comment and open PR are off until `AICOMMANDER_GITHUB_WRITES=1` is set in `commander.env` and the GitHub token on the Accounts page has write access. Each write still needs the owner's approval in the Approval Center and is checked again against GitHub when it runs (docs/SERVER.md).

## Project work locations

Each project points at where its code lives (Project setup page): a folder on this host, or a folder on the project's own server over SSH. Steering files (memory, notes, plans) stay in `commander-data`.

- Local folders must be under `AICOMMANDER_WORKSPACE_ROOTS`. In Compose, mount the checkouts into the `commander` service and list the mount point there.
- For a server over SSH, the user Commander runs as needs an SSH key that the server accepts and the server's host key in its `known_hosts` (connect once by hand as that user: `ssh deploy@server true`). Commander uses batch mode with strict host keys: it never types a password and refuses an unknown host. Claude Code must be installed and signed in on that server.
- Work mode (edits and the owner's listed commands) stays off until `AICOMMANDER_ORCHESTRATOR_WRITES=1` is set and the owner switches a project to work mode.
- To give Commander an orchestrator session that already exists in that folder, paste its id in Project setup ("Continue an existing Claude Code session"). The id must belong to the sign-in Claude Code uses there, and should be a session of this project: the CLI follows an id wherever it was started. Close the session in the terminal first.
- The Codex advisor needs `CODEX_ADVISOR_ISOLATION`. The image sets `runner`. Run without Docker and it stays off until you choose `dedicated-user` or `accept-host-reads` (RELAY.md).

## Restarts and the writer lock

A normal `docker compose stop`, `restart` or `down` sends SIGTERM, and Commander releases the store's writer lock (20 s grace period). After a host reboot, the lock is taken over automatically. After `docker kill` or an OOM kill, Commander cannot prove the old writer is gone and refuses to start. The message names the holder and its lock token. When you are sure no other Commander uses the volume, start once with the token:

```sh
docker compose -f deploy/compose.yaml stop commander
docker compose -f deploy/compose.yaml run -d --name commander-unlock -e AICOMMANDER_BREAK_LOCK_TOKEN=<token> --no-deps commander
# once it logs "store opened":
docker stop commander-unlock && docker rm commander-unlock
docker compose -f deploy/compose.yaml up -d
```

## Before anything else reaches it

Commander is not exposed publicly yet. Before it is: put an HTTPS reverse proxy in front, set `AICOMMANDER_ALLOWED_ORIGINS` to the HTTPS address, remove `AICOMMANDER_INSECURE_DEV_COOKIES`, and set `AICOMMANDER_TRUST_PROXY` to the proxy's hop count (usually 1).

## Checked

Built and run in a sandbox on 26 Nov 2026 (Claude Code 2.1.332, Codex 0.172.0):

- health 200, owner sign-in, Accounts list with `secretStore: true`, `master.key` 0600 and `/secrets` 0700, owned by `commander`;
- `codex --version`, `claude --version` and `codex login status` through the runner, running as `uid=10002`;
- the advisor container gets `Permission denied` on `/data` and `/secrets`, and the commander container gets it on `/home/advisor`;
- the runner refuses any program other than codex and claude (`deploy/advisor-runner/runner.test.mjs`);
- `restart commander` comes back without a lock prompt, and a stale lock from a crashed start was broken with its token.
