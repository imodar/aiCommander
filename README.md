# AI Command Center (aiCommander)

A self-hosted, mobile-first control center for teams of AI agents. One owner signs in, talks to an advisor, and the advisor works with an orchestrator (Claude Code) on each project. Commander is the hub: it keeps each project's steering, its conversations, approvals and audit trail. The project's code stays where the project runs.

## Two halves of a project

- **In Commander: steering.** Project memory, notes, plans and decisions, plus the conversation log. Stored in Commander's data root and given to the agents as context. Never written into the project's code or onto its server.
- **On the project's side: code.** Each project points at its own work location (a folder on this machine, or a folder on the project's own server over SSH) and is bound to one chosen GitHub repository. The orchestrator works there; saves, commits and deploys stay there.

## What is in it

| Area | Pages |
|---|---|
| Work | Overview, Projects, Command Room (chat), Sessions, Live Operations, Project setup |
| Knowledge | Steering, Project Brain (read-only copy of the repo's instruction files), Effective Instructions, Agent Studio |
| Infrastructure | Servers & Docker, Environments, Endpoints, Connections, Providers & Runtimes, Accounts & Keys |
| Control | Approval Center, Security & Audit, Backup & Recovery, Analytics |

Defaults are the safe ones: localhost only, the orchestrator is read-only, GitHub writes and work mode are off until the owner turns them on, every write to GitHub goes through an approval, and the MCP endpoint for an external ChatGPT is read-only. A page that has nothing behind it says so; nothing shows made-up data.

## Layout

- `apps/server`: HTTP API (REST + SSE), owner sign-in, service tokens, all project services ([docs/SERVER.md](docs/SERVER.md)).
- `apps/web`: the React interface the server serves at `/`.
- `packages/contracts`: shared data contracts.
- `packages/filestore`: durable single-writer file store ([docs/STORAGE.md](docs/STORAGE.md)).
- `packages/relay`: advisor ↔ orchestrator relay on the owner's own Claude Code and Codex sign-ins, steering hand-over, work locations ([docs/RELAY.md](docs/RELAY.md)).
- `packages/hostbridge`, `packages/monitoring`: read-only server and Docker monitoring through a restricted host bridge ([docs/MONITORING.md](docs/MONITORING.md)).
- `packages/mcp`: authenticated MCP endpoint for an external ChatGPT advisor; read by default, owner-gated writes ([docs/MCP.md](docs/MCP.md)).
- `apps/server/src/comms`, `direct/switch.ts`, `observe/`: messages to existing sessions, recoverable account switching, server-side observation ([docs/COMMS.md](docs/COMMS.md)).
- `deploy/host/`: install, update and requirements-check scripts for a VPS with systemd and HTTPS ([docs/DEPLOY-SERVER.md](docs/DEPLOY-SERVER.md)).
- `deploy/`: Docker Compose setup with a separate advisor user ([docs/DEPLOY.md](docs/DEPLOY.md)); day-to-day operation is in [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Run it locally

```sh
npm ci
npm run check        # typecheck + all tests
npm run build:web

mkdir -p -m 700 ~/.local/share/aicommander
printf '%s' "$OWNER_PASSWORD" | npm run -s --workspace @aicommander/server hash-password   # prints scrypt$...

AICOMMANDER_DATA_ROOT=~/.local/share/aicommander \
AICOMMANDER_OWNER_USERNAME=owner \
AICOMMANDER_OWNER_PASSWORD_HASH='scrypt$...' \
AICOMMANDER_ALLOWED_ORIGINS=http://localhost:8787 \
AICOMMANDER_INSECURE_DEV_COOKIES=1 \
AICOMMANDER_WEB_DIST="$PWD/apps/web/dist" \
AICOMMANDER_ADVISOR=claude \
npm start
```

Then open http://localhost:8787. `AICOMMANDER_ADVISOR=claude` turns the relay on with the Claude Code CLI that is installed and signed in on this machine; leave it out and the rest of Commander still works. Set `AICOMMANDER_WORKSPACE_ROOTS` to the folders your projects' checkouts live under before pointing a project at a local folder. Every setting is listed in [docs/SERVER.md](docs/SERVER.md).

Requires Node ≥ 22.12 on Linux (or WSL) for the full filesystem safety checks.
