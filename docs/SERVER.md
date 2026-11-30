# Backend API server (`apps/server`)

Fastify 5 HTTP server: REST for commands and queries, SSE for live events, owner sign-in, service tokens, and read-only import of project instruction Markdown. It is the **only writer** of the data root (the file store takes an exclusive lock on open).

## Run

```sh
npm install
mkdir -p -m 700 /srv/aicommander-data
printf '%s' "$OWNER_PASSWORD" | npm run -s --workspace @aicommander/server hash-password   # prints scrypt$...
AICOMMANDER_DATA_ROOT=/srv/aicommander-data \
AICOMMANDER_OWNER_USERNAME=modar \
AICOMMANDER_OWNER_PASSWORD_HASH='scrypt$...' \
AICOMMANDER_ALLOWED_ORIGINS=https://commander.example.com \
npm start
```

Local http development: add `AICOMMANDER_INSECURE_DEV_COOKIES=1` and use `http://127.0.0.1:<port>` as the origin.

| Variable | Default | Meaning |
|---|---|---|
| `AICOMMANDER_DATA_ROOT` | required | Absolute path of the data volume (0700, trusted local filesystem, see STORAGE.md) |
| `AICOMMANDER_OWNER_USERNAME` | required | Owner login name |
| `AICOMMANDER_OWNER_PASSWORD_HASH` | required | Output of `hash-password`. Never the password itself |
| `AICOMMANDER_ALLOWED_ORIGINS` | required | Comma-separated exact origins allowed to make state-changing requests |
| `AICOMMANDER_HOST` / `AICOMMANDER_PORT` | `127.0.0.1` / `8787` | Listen address |
| `AICOMMANDER_TRUST_PROXY` | `false` | Hop count or proxy address when behind a reverse proxy (`true` is refused) |
| `AICOMMANDER_INSECURE_DEV_COOKIES` | `0` | `1` drops `Secure` and the `__Host-` cookie prefix, for local http only |
| `AICOMMANDER_SESSION_IDLE_MINUTES` / `_ABSOLUTE_HOURS` | `480` / `24` | Login session lifetime |
| `AICOMMANDER_SERVICE_PRINCIPALS_FILE` | none | 0600 JSON file of service tokens (digests only), see below |
| `AICOMMANDER_IMPORT_ROOTS` | none (import disabled) | Colon-separated directories under which workspace sources may be imported |
| `AICOMMANDER_LOG_LEVEL` | `info` | pino level |
| `AICOMMANDER_WEB_DIST` | none | Built frontend (`apps/web/dist`) to serve at `/` |
| `AICOMMANDER_INFRA_CONFIG` | none | Monitoring bridge config (docs/MONITORING.md); without it `/api/infra/*` report `capability: "disabled"` |
| `AICOMMANDER_MCP_SIGNING_KEY_FILE` + `AICOMMANDER_PUBLIC_BASE_URL` | none | Both set = MCP endpoint for external ChatGPT mounted (read-only tools). Key file: ≥32 random bytes, chmod 600, owned by the server user |
| `AICOMMANDER_GITHUB_TOKEN_FILE` | none | GitHub read access with a token (fine-grained, read-only repo scopes recommended). 0600 file owned by the server user |
| `AICOMMANDER_GITHUB_APP_ID` + `_APP_KEY_FILE` + `_APP_INSTALLATION_ID` | none | GitHub App instead of a token (all three or none; not together with the token). Key file: the App's PEM, 0600 |
| `AICOMMANDER_GITHUB_API_URL` | `https://api.github.com` | GitHub Enterprise API base |
| `AICOMMANDER_RUNTIMES_FILE` | none | JSON runtime overrides (below); not group/world writable |
| `AICOMMANDER_SECRETS_DIR` | none (Accounts and MCP servers read-only) | Encrypted secret store for the Accounts & Keys page and MCP servers. A chmod 700 folder owned by the server user, **outside** the data root; `master.key` is created in it on first start. Back it up separately from the data root |
| `AICOMMANDER_GITHUB_WRITES` | `0` | `1` enables merge, comment and open PR, each only after the owner approves it (below) |
| `AICOMMANDER_WORKSPACE_ROOTS` | none | Colon-separated absolute folders a project's local work location may be under (the import roots also count) |
| `AICOMMANDER_ORCHESTRATOR_WRITES` | `0` | `1` allows work mode: the orchestrator may edit files and run the owner's listed commands in a project's work location, for projects the owner switched to work mode (RELAY.md) |
| `AICOMMANDER_BREAK_LOCK_TOKEN` | none | Set for one start to break a writer lock left by a writer that is certainly gone; the refusal message prints the token (STORAGE.md) |
| `AICOMMANDER_ALLOW_NON_LOOPBACK_BIND` | `0` | Commander is localhost-only for now; `1` only inside a container whose port is published on 127.0.0.1 |

## Authentication

- **Owner (browser):** `POST /api/auth/login {username, password}` → 204 and an `HttpOnly; SameSite=Strict` cookie (`__Host-aic_session` with `Secure` in production). Passwords are scrypt (N=2^15, r=8). Five attempts per client address per 15 minutes (reserved before the password check, cleared on success), then 429 with `Retry-After`; at most 4 password checks run at once. There is no global lockout, so nobody can lock the owner out. Behind a proxy, set `AICOMMANDER_TRUST_PROXY` to the exact hop count, otherwise all clients share one limit. Sessions live in memory: a restart signs the owner out.
- **CSRF:** every non-GET request with the cookie must send `X-CSRF-Token` (from `GET /api/auth/me`) and, when the browser sends them, an allowed `Origin` and a non-cross-site `Sec-Fetch-Site`. Only `application/json` bodies are parsed (text/plain and form posts get 415).
- **Service principals (bearer):** `Authorization: Bearer aic_...`. The file holds SHA-256 digests, never tokens; it must be mode 0600:
  ```json
  [{ "actor": {"kind": "agent", "id": "agent-bridge"}, "tokenSha256": "<hex>", "projects": ["prj_..."], "scopes": ["read", "write"] }]
  ```
  `projects` may be `"*"`. Scopes are `read` and `write`; `admin` (create projects, import) is owner-only.
- A project the caller may not access answers exactly like a missing one (404).
- Every route except `GET /api/health` and `POST /api/auth/login` requires authentication; the check uses the matched route, so percent-encoded paths cannot skip it.
- Only the owner may post `kind: "system"` messages.
- TLS and HSTS are the reverse proxy's job. Rate limits cover sign-in only.

## Routes

Direct mode routes (`/api/direct/...`) are listed in [DIRECT.md](DIRECT.md).

All bodies are JSON. Errors are `{ "error": ApiError }` (`packages/contracts/src/observed.ts`). Reads return `Observed<T>` with `source: "filestore"`.

| Method and path | Scope | Body → response |
|---|---|---|
| `GET /api/health` | public | `{status: "ok"}` |
| `POST /api/auth/login` | public | `LoginRequest` → 204 |
| `POST /api/auth/logout` | any | → 204 |
| `GET /api/auth/me` | cookie | → `MeResponse {actor, csrfToken, expiresAt}` |
| `GET /api/projects` | read | → `Observed<Project[]>` (only accessible projects) |
| `POST /api/projects` | admin | `CreateProjectInput` → 201 `Project` |
| `GET /api/projects/:pid` | read | → `Observed<Project>` |
| `GET /api/projects/:pid/sessions` | read | → `Observed<Session[]>` |
| `POST /api/projects/:pid/sessions` | write | `OpenSessionInput` → 201 `Session` |
| `GET /api/projects/:pid/sessions/:sid` | read | → `Observed<Session>` |
| `GET /api/projects/:pid/sessions/:sid/messages` | read | → `Observed<Message[]>` |
| `POST /api/projects/:pid/sessions/:sid/messages` | write | `AppendMessageRequest` (no `sender`; the server sets it from the identity) → 201 new / 200 idempotent retry `Message`; 409 when the id is reused with other content or the project/session refuses writes |
| `GET /api/projects/:pid/events` | read | SSE, see below |
| `GET /api/projects/:pid/brain` | read | → `Observed<BrainIndex>`; `data: null` with `capability: "disabled"` or `freshness: "unknown"` when nothing was imported |
| `POST /api/projects/:pid/brain/import` | admin | `ImportBrainRequest {sourceIndex?}` → 201 `BrainIndex` |
| `GET /api/projects/:pid/brain/:docId` | read | → `Observed<BrainDocument>` (raw untrusted Markdown) |

Approvals, GitHub and runtimes:

| Method and path | Scope | Body → response |
|---|---|---|
| `GET /api/events` | admin | SSE: `ready` on connect, then `approvals.changed`, `runtimes.changed`, `github.changed` (no history; re-fetch on `ready`) |
| `GET /api/approvals/summary` | read | → `ApprovalSummary {pending, byProject}` (accessible projects only) |
| `GET /api/projects/:pid/approvals[/:aid]` | read | → `Observed<Approval[]>` / `Observed<Approval>` |
| `POST /api/projects/:pid/approvals` | write | `CreateApprovalRequest` → 201 `Approval` (archived project 409, args over 16 KiB 413) |
| `POST /api/projects/:pid/approvals/:aid/decision` | admin | `DecideApprovalRequest {decision, argsHash, note?}` → `Approval`; the hash must be the one shown |
| `POST /api/projects/:pid/approvals/:aid/consume` | write | `ConsumeApprovalRequest` → `{approval, operationId}`; once only, requester or owner, same action/target/hash; a changed `revision` invalidates (409) |
| `POST /api/projects/:pid/approvals/:aid/result` | write | `{outcome, detail?}` (outcome succeeded, failed or unknown) → completes the operation intent |
| `POST /api/projects/:pid/approvals/:aid/execute` | write | GitHub actions only (`github.pr.merge`, `github.pr.comment`, `github.pr.create`): re-checks the target on GitHub, consumes the approval once, makes the one write and records the outcome → `{approval, outcome, detail, url?}`. 409 when `AICOMMANDER_GITHUB_WRITES` is not `1`, when not approved, or when the PR head or branch moved (the approval is then invalidated). Generic `consume` refuses these actions |
| `GET /api/github/status` / `repos` / `repos/:o/:r/pulls` / `repos/:o/:r/commits/:sha/checks` | admin | → `Observed<…>`; `capability: "disabled"` when GitHub is not configured |
| `GET /api/projects/:pid/github` | read | → `Observed<ProjectGitHub>` for the project's repository in effect: its GitHub binding, else its github.com git source; `unsupported` when it has neither |
| `GET /api/projects/:pid/github/binding` | read | → `{data: ProjectGitHubBindingView}`: the binding, the repository and account in effect, and the git-source repos |
| `PUT /api/projects/:pid/github/binding` | admin | `{repo: "owner/name", accountId?: acc_… \| null}` → the view. The account must be a stored GitHub token account; null = the server default. Audited as `github.binding_changed` |
| `DELETE /api/projects/:pid/github/binding` | admin | removes the binding (back to the git source) |
| `GET/POST /api/monitoring/servers`, `DELETE /api/monitoring/servers/:id` | admin | monitored servers managed from the UI (docs/MONITORING.md) |
| `GET /api/runtimes` | admin | → `RuntimeRegistry {providers, assignments}` (keys are never returned) |
| `POST /api/runtimes/:providerId/test` | admin | runs the health check (CLI `--version`, or GET the API's models list) → `RuntimeProvider` |
| `PUT /api/runtimes/assignments/:role` / `DELETE` | admin | `SetAssignmentRequest {providerId, model}` → `RuntimeAssignment` / 204 |

Approvals follow SECURITY.md: a record binds requester, action, target, a SHA-256 of the canonical (sorted-key) arguments, the revision and an expiry. Only the owner decides. Consumption records an operation intent with idempotency key `approval:<id>`, so a side effect is tracked and never replayed; a Commander approval never replaces GitHub's own reviews or rules. The GitHub client reads with GET, refuses redirects, caches 30 s and never returns the credential.

Each project can bind its own repository and GitHub account (`settings/github-bindings.json`, owner only), so several GitHub accounts are in use at once. The project's PR panel, its approval requests (the target must be the bound repo) and approved writes all use the binding. If the bound account is removed, the project shows that and makes no calls: it never falls back to another account. If the binding moves to another repository after an approval, execution refuses. Account-wide views (`/api/github/status`, `repos`, `pulls`, `checks`) take `?account=acc_…` to browse one stored account. Only the binding lives in Commander. The code stays on GitHub and on the project's server.

GitHub writes run only through `execute` on an approved request, and only when `AICOMMANDER_GITHUB_WRITES=1` (off by default; the active GitHub token needs write access). The request binds the target to the project's own github source repo:

| Action | Target | Args | Revision (bound) |
|---|---|---|---|
| `github.pr.merge` | `github:<owner>/<repo>#<n>` | `{method: merge \| squash \| rebase}` | the PR head SHA; merge sends it as `sha`, so GitHub refuses if the head moved |
| `github.pr.comment` | `github:<owner>/<repo>#<n>` | `{body}` (≤ 10 000 chars) | optional head SHA |
| `github.pr.create` | `github:<owner>/<repo>` | `{title, head, base, body?, draft?}` | the head branch SHA |

Outcomes: a 2xx is `succeeded` (with the URL), a 4xx is `failed` with GitHub's message (branch protection, required reviews and checks stay authoritative), a 5xx or no answer is `unknown` and is never retried automatically: check GitHub before requesting again. Each run writes an audit line and emits `approvals.changed` and `github.changed`. In the web UI, the repo panel of a project has Request merge and Request comment on each open PR, and an approved GitHub request shows Run on GitHub now in the Approval Center.

Runtimes file (`AICOMMANDER_RUNTIMES_FILE`), every field optional:

```json
{ "providers": {
  "codex":         { "command": "/usr/local/bin/codex" },
  "glm":           { "keyFile": "/home/modar/aic-secrets/zai_key" },
  "anthropic-api": { "keyFile": "/home/modar/aic-secrets/anthropic_key", "models": ["claude-sonnet-5-5"] },
  "openai-api":    { "disabled": true } },
  "mcpCommands": ["/usr/local/bin/mcp-server-filesystem"] }
```

CLI runtimes use the owner's own logins (nothing is extracted); API keys are read only from 0600 files at check time. Role assignments are stored in the data root (`settings/runtimes.json`).

**OpenRouter** (`openrouter`) needs no file entry: add an OpenRouter key under Accounts & Keys (kind `openrouter-api-key`, checked against `GET https://openrouter.ai/api/v1/key` before it is saved). Commander then runs Claude Code itself with `ANTHROPIC_BASE_URL=https://openrouter.ai/api` and `ANTHROPIC_AUTH_TOKEN=<key>`, the setup OpenRouter documents; Commander adds no relay of its own. It can be the advisor, the orchestrator, a worker or a team member, with any OpenRouter model id (`openai/gpt-5`, `anthropic/claude-sonnet-4.5`; the picker lists OpenRouter's live models after Test connection). Choosing it without a key picks the first OpenRouter key; with no key at all it refuses, so it never runs on the machine's Claude sign-in by mistake. Usage is billed separately on the OpenRouter credits, and the UI says so. Like a Z.ai key, the key never leaves this server: a member on an SSH project is refused.

**OmniRoute** (`omniroute`) is the free-model gateway that `deploy/account` installs beside Commander (see [OMNIROUTE.md](OMNIROUTE.md)). It needs no file entry either: once the server holds Commander's OmniRoute key (`OMNIROUTE_KEY_FILE` in `paths.env`, written by the install and update scripts), a read-only account `system-omniroute` appears under Accounts & Keys. Commander runs Claude Code with `ANTHROPIC_BASE_URL=$OMNIROUTE_URL` (loopback only), that key, and every model alias set to `auto/coding:free`, so a role or member with no model chosen still lands on a free route. It can be the advisor, the orchestrator, a worker or a team member; it refuses without the key and never falls back to the machine's Claude sign-in. Its members work on folders on this server only.

Accounts and MCP servers (all owner only; no route ever returns a secret value):

| Method and path | Body → response |
|---|---|
| `GET /api/accounts` | → `Observed<AccountsView {storeConfigured, accounts}>`; always lists this machine's own Claude and Codex sign-ins (read only) |
| `POST /api/accounts` | `CreateAccountRequest`: `{kind: github-token \| *-api-key, label, secret}` (verified with the service first; 400 if refused, nothing stored) or `{kind: claude-cli \| codex-cli, label}` (new private profile) → 201 `Account` |
| `PATCH /api/accounts/:id` | `{label?, secret?, active?: true}`: rename, replace a secret (verified first), or make a GitHub token the one the GitHub views use |
| `DELETE /api/accounts/:id` | → 204; deletes the encrypted secret or the profile folder |
| `POST /api/accounts/:id/check` | re-checks: `GET /user` for GitHub, the models list for API keys, `claude auth status` / `codex login status` for sign-ins |
| `POST /api/accounts/:id/login`, `GET` same, `POST .../login/code {code}`, `DELETE .../login` | official CLI sign-in (`claude auth login`, `codex login --device-auth`) in the account's profile; the UI gets only the sign-in URL (allowlisted hosts) and device code; a pasted code goes to the CLI's stdin and is not stored |
| `POST /api/accounts/:id/logout` | signs an isolated profile out (never this machine's own sign-in) |
| `GET /api/mcp-servers` | → `Observed<McpServersView {storeConfigured, allowedCommands, servers}>` |
| `POST /api/mcp-servers` | `{name, transport: "http", url, headers?, roles?}` (https, or http on localhost) or `{name, transport: "stdio", command, args?, env?, roles?}` (command must be listed in the runtimes file `mcpCommands`) → 201 |
| `PATCH /api/mcp-servers/:id` / `DELETE` | `{name?, enabled?, roles?, headers?, env?}` / 204 |
| `POST /api/mcp-servers/:id/test` | MCP `initialize` + `tools/list`; stores server name, version and tool names |

Runtime assignments take an optional `accountId` (an account of the runtime's kind). Server code gets what a runtime needs with `ctx.runtimes.envFor(role)` (`CLAUDE_CONFIG_DIR` / `CODEX_HOME` for a profile, or the API key) and `ctx.mcpServers.configFor(role)` (an `mcpServers` object with secrets resolved). CLI binaries resolve as: runtimes file `command`, then `CLAUDE_PATH` / `CODEX_PATH`, then `PATH` without `node_modules/.bin`.

A message is acknowledged (201) only after its event is fsynced; `deliveryState: "persisted"` means exactly that, nothing about delivery to a runtime.

## Live events (SSE)

`GET /api/projects/:pid/events` (cookie or bearer). Each frame:

```
id: <opaque resume cursor>
event: <EventEnvelope.type>
data: <EventEnvelope JSON>
```

- History is replayed first, then new events are pushed as they commit.
- Reconnect with `Last-Event-ID` (EventSource does this) or `?cursor=`: delivery resumes exactly after the last frame received. The cursor holds the last seq per stream, so it does not depend on clocks. Up to about 90 sessions it is self-contained (`c1.`); beyond that it is a reference to a snapshot the server keeps in memory plus the sessions that moved since (`c2.`), so it stays a few KiB for any project size. A `c2.` cursor from before a restart, or a malformed one, replays from the beginning; clients dedupe on `EventEnvelope.id`. Cursors over 12 KiB are refused (400).
- Order: each stream (project, session events, session messages) is in seq order; across streams the merge is by `recordedAt` and only approximate.
- Heartbeat comment every 15 s. The stream ends when the login session expires or is logged out, and on server shutdown (so SIGTERM closes the store cleanly). At most 8 open streams per identity. A client that does not drain its buffer within 30 s is disconnected and resumes with its cursor.
- In-process writers must call `ctx.bus.notify(projectId)` after a commit; the heartbeat also re-checks, so a missed notify delays delivery by at most one heartbeat.

## Project brain import (read-only)

Imports instruction Markdown from a project's `workspace` source ref: a checkout mounted read-only under one of `AICOMMANDER_IMPORT_ROOTS`. `git` URLs are not fetched.

- Files: `CLAUDE.md` and `AGENTS.md` anywhere, `.claude/README.md`, and `.md` files under `.claude/{agents,rules,skills,commands}/`. Other dot-directories, `node_modules`, `vendor` and build output are skipped.
- Nothing in the source is written or executed, and no `git` command is run; the commit and branch are read from `.git/HEAD` and refs as text.
- Symlinks are not followed (files are opened with `O_NOFOLLOW` and the opened descriptor's real path is checked against the source root). Limits: depth 8, 1000 files, 512 KiB per file, 16 MiB per import.
- Each document records its path, kind, `sourceSha256` (original bytes), `storedSha256`, and a redaction count. Common credential formats are replaced with `[REDACTED:<kind>]` before storage; this is best effort, not a guarantee. `applicability` is `unknown` until something actually evaluates it.
- Stored copies are content-addressed and the manifest is written last, so a crash mid-import leaves the previous import intact. A stored copy whose hash no longer matches is refused (500 `storage_corrupt`).
- Verified against the real plusINTRANET checkout at 8ed5d7a: 43 documents, 0 skipped, source tree unchanged afterwards.

## Localhost demo (one process)

```sh
npm install && npm run build:web
mkdir -p -m 700 ~/aic-data ~/aic-secrets
head -c 32 /dev/urandom > ~/aic-secrets/mcp_key && chmod 600 ~/aic-secrets/mcp_key
export AICOMMANDER_DATA_ROOT=~/aic-data AICOMMANDER_OWNER_USERNAME=modar \
  AICOMMANDER_OWNER_PASSWORD_HASH="$(printf '%s' "$PW" | npm run -s -w @aicommander/server hash-password)" \
  AICOMMANDER_ALLOWED_ORIGINS=http://127.0.0.1:8787 AICOMMANDER_INSECURE_DEV_COOKIES=1 \
  AICOMMANDER_WEB_DIST=$PWD/apps/web/dist AICOMMANDER_IMPORT_ROOTS=$HOME/code \
  AICOMMANDER_MCP_SIGNING_KEY_FILE=~/aic-secrets/mcp_key AICOMMANDER_PUBLIC_BASE_URL=http://127.0.0.1:8787
npm start   # http://127.0.0.1:8787
```

What one process serves:
- `/` and everything not under `/api/`: the frontend, with `script-src 'self'` and no inline scripts or styles.
- `/api/infra/*` and `GET /api/infra/events` (owner only): monitoring from `packages/monitoring`. The events stream has no durable cursor; it sends `event: ready` on every connect so clients re-fetch the REST routes.
- `/mcp`, `/authorize`, `/token`, `/register`, `/revoke`, `/oauth/consent`, `/.well-known/oauth-*`: the MCP app from `packages/mcp`, handed the raw request (it does its own auth and body parsing). Its consent page sends a signed-out browser to `/login?return=<path>`. ChatGPT cannot reach a localhost URL; see docs/MCP.md for tunnels.
- `POST /api/projects/:pid/sessions/:sid/status {to, reason?}` (owner only): paused keeps conversation and stops new dispatch; archived refuses new conversation and dispatch (rules in `packages/contracts/src/policy.ts`).

### Project steering and work location

| Route | Scope | What |
|---|---|---|
| `GET /api/projects/:pid/steering` | owner | The project's steering documents and what the agents receive right now (documents, characters, fingerprint) |
| `GET /api/projects/:pid/steering/:docId` | owner | One document `{meta, markdown}` |
| `POST /api/projects/:pid/steering` | owner | New document `{title, kind, markdown?, shareWithAgents?}` |
| `PUT /api/projects/:pid/steering/:docId` | owner | Edit; `ifUpdatedAt` refuses to overwrite a newer version (409) |
| `DELETE /api/projects/:pid/steering/:docId` | owner | Remove (the two built-in documents stay) |
| `GET /api/projects/:pid/workspace` | owner | The work location setting, where the orchestrator runs right now, whether work mode is allowed on this server, and the allowed local folders |
| `PUT /api/projects/:pid/workspace` | owner | `{location: {kind: "none"} \| {kind: "local", path} \| {kind: "ssh", destination, port?, path, claudePath?}, access: "read" \| "write", allowedCommands: []}` |
| `POST /api/projects/:pid/workspace/test` | owner | Checks the location step by step (connection, folder, git checkout, `claude --version`). Changes nothing |

Steering files live in the data root, so backups include them. Steering edits and work location changes are recorded in the security log (`steering.changed`, `workspace.changed`). Workers in Agent Studio take an optional `instructions` field on `POST`/`PATCH /api/agents`.

For Docker Compose on one host (advisor in its own container, secrets volume), see docs/DEPLOY.md.

## Not built yet

- A per-change approval step for the orchestrator's edits: work mode is the owner's standing permission for one project, with an explicit command list (RELAY.md).
- Driving an orchestrator session while it is still open in a terminal: Commander continues an existing session by its id (Project setup, RELAY.md), but a terminal that has it open at the same time does not see Commander's turns.
- Streaming the orchestrator's tool events to the UI while it works (the result and the delegations are recorded when the run ends).
