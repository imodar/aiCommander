# Advisor → Claude relay (workstream D, slice 2)

> Direct mode (the Command Room default, typing into native Claude Code sessions) is described in [DIRECT.md](DIRECT.md). The relay below runs only in Advisor and Collaboration mode.

> Change (Direct mode): an owner chat message reaches the advisor only when its recipients name it. `[advisor]` = Advisor mode (the orchestrator is never contacted), `[advisor, orchestrator]` = Collaboration. A message with no recipients is only stored; API clients that relied on the old default must now set recipients.

Status: implemented and tested with fake providers. The default Claude path (the owner's own Claude Code CLI) has been run for real: a read-only tool call, resume, and a refused write (see "What was verified"). **The full Codex ↔ Claude round trip has not yet run on the owner's machine.** No API key is needed for the default path.

## Advisors

| Advisor | Runtime | Auth | How it consults Claude |
|---|---|---|---|
| `CodexAdvisor` (**default**) | Owner's installed Codex CLI through the Codex SDK (`codex exec`) | Whatever login the CLI holds, e.g. Sign in with ChatGPT. No API key. Commander never opens the CLI's credential file; `probeLogin()` only runs `codex login status`. | Structured output `{"action":"ask_orchestrator"|"answer","text":...}`; the relay dispatches each request |
| `OpenAIAdvisor` (optional) | Responses API | OpenAI Platform API key | `ask_orchestrator` function tool |

The Codex thread is `read-only`, `approvalPolicy: never`, with no network and no web search. MCP servers from the owner's own `~/.codex/config.toml` are switched off for the advisor (`-c mcp_servers={}`), and its shell tool inherits no environment (`shell_environment_policy.inherit="none"`). **Open (owner decision): Codex's read-only sandbox still allows reads anywhere the OS user can read.** The real fix is OS-level: run the advisor (and orchestrator) as a dedicated local user whose home holds only its own CLI sign-ins, with the working directory readable to it. Until then, so run Commander under a user account that has nothing sensitive beyond what the advisor may see, or give it a dedicated machine user. Only allowlisted environment variables reach the CLI. Its thread id is bound to the platform session (`runtime: codex`) and resumed, so the advisor keeps one persistent conversation per session. Orchestrator replies reach it fenced and labelled as untrusted data.

## Orchestrators

| Orchestrator | Runtime | Auth |
|---|---|---|
| `ClaudeCliOrchestrator` (**default**) | Owner's unmodified Claude Code CLI, headless: `claude -p --output-format stream-json` | Whatever login the CLI holds (the owner's Claude subscription). No API key: `ANTHROPIC_API_KEY` is never passed through, and the run is refused if the CLI reports an API-key credential source. |
| `ClaudeOrchestrator` (optional) | Claude Agent SDK | Anthropic Console API key only (Anthropic does not allow subscription login in products built on the Agent SDK) |

Both are read-only and scoped to their working directory: only `Read`, `Glob` and `Grep` exist, and they are deliberately **not** pre-approved (a blanket `allowedTools` rule lets them read anywhere on the machine). Without one, Claude Code allows reads inside the working directory and `dontAsk` denies the rest, including absolute paths and symlinks that point outside. This was verified against the real CLI 2.1.332: with the blanket rule an outside file was readable, without it Read, Grep and Glob outside were all denied. No settings files, hooks or MCP servers are loaded. The CLI run is capped with `--max-turns 12` and `--max-budget-usd 2`; the working directory is resolved to its canonical path. The CLI gets the prompt on stdin (never on the command line), runs in `CLAUDE_ORCHESTRATOR_WORKDIR` with an allowlisted environment, and its session id is bound and resumed with `--resume`.

**By default this is a Claude Code session that Commander starts itself, and it is never presented as an existing one.** `status()` reports it as "local Claude Code session". To hand Commander an orchestrator the owner already works with (for example the plusINTRANET one), the project names that session by its id in Project setup; Commander then continues it with the CLI's own `--resume <id>`. See "Continuing an existing orchestrator session" below.

## Flow

```text
owner ──chat──▶ advisor ──────ask_orchestrator──────▶ Claude orchestrator
  ▲              (Codex CLI)   (structured reply)     (local Claude Code CLI, read-only)
  └──── chat ◀── advisor answer ◀──── chat reply ◀──────────┘
```

Each hop is a persisted message in the platform session, all with one `correlationId`:

| # | Sender | Kind | Recipients | Delivery states |
|---|---|---|---|---|
| 1 | owner | `chat` | advisor | `persisted` → `dispatched` → `delivered` / `failed` |
| 2 | `openai:advisor` | `instruction` | orchestrator | `persisted` → `dispatched` → `delivered` / `failed` |
| 3 | `claude-code:orchestrator` | `chat` | advisor | reply text |
| 4 | `openai:advisor` | `chat` | owner | final answer |
| – | `service:relay` | `system` | – | notices: not configured, paused, failed |

The Claude native session id is recorded as a `session.runtime_bound` event, and the next request in the same platform session resumes it. The advisor's context is rebuilt from the persisted owner/advisor messages each time (`store: false` at OpenAI), so continuity does not depend on either provider, and history survives a browser close or a server restart.

## Safety rules

- **Credentials.** By default both sides use the owner's own signed-in CLIs (Codex, Claude Code). Commander never reads, copies or forwards their credentials, and passes no API keys to them. The optional API adapters use API keys only: the Agent SDK run is **aborted** if the SDK reports any other credential source, because Anthropic does not allow subscription login in products built on the Agent SDK.
- **Claude is read-only in this slice.** `tools: [Read, Glob, Grep]`, `permissionMode: "dontAsk"`, no MCP servers, `settingSources: []` (no hooks, settings or CLAUDE.md auto-loaded from disk), and a dedicated `CLAUDE_CONFIG_DIR`. The subprocess environment is **replaced**: only `PATH`, `HOME`, `CLAUDE_CONFIG_DIR`, `ANTHROPIC_API_KEY` and a client tag are passed through. The working directory should be an isolated checkout.
- **Bounded.** At most 3 orchestrator calls and 6 advisor rounds per owner message, 12 Claude turns, $1 Claude budget and 10 minutes per call, 20 minutes per request. One request per session at a time (`RelayBusyError`). The owner can cancel.
- **No fake success.** A missing key or model reports `not_configured`, records a visible system notice, and contacts nobody. Provider errors are recorded as `failed` with a reason that never includes request bodies or headers.
- **Paused projects and sessions** keep the owner's messages but dispatch nothing. The status is checked again before every orchestrator call, so pausing while the advisor is thinking stops the next hop. A request that is already cancelled never starts a CLI, and a run that finishes after cancel is reported as cancelled. Closed sessions refuse new messages (store rule).
- **Atomic dispatch.** Every external call (advisor turn, orchestrator run) is first recorded as an operation intent with `beginOperation`, keyed by the hop's message id, under the store's session lock. The store refuses it if the project or session is paused or archived at that instant, so a pause can't slip in between the check and the dispatch. The outcome is recorded with `completeOperation`. The text dispatched is exactly the stored (possibly truncated) text.
- **Late output is kept.** If a session is archived or closed while a provider works, its reply is stored as a correlated `status` message (a late result), not dropped.
- **No duplicate side effects.** A message goes durably to `dispatched` *before* the provider call. On startup, `Relay.reconcile()` marks anything still `persisted` or `dispatched` as `unknown`, with the reason, and **never re-sends it**. A client retry with the same message id is recognised and not run twice.

## Configuration

Set these through the deployment's secret store. Never put them in the repository or the chat.

| Variable | Required | Purpose |
|---|---|---|
| `CODEX_ADVISOR_WORKDIR` | yes (Codex) | Read-only working directory for the advisor |
| `CODEX_PATH` | no | Owner's `codex` binary; defaults to the SDK's bundled CLI |
| `CODEX_ADVISOR_PATH` | no | Binary for the advisor only; wins over `CODEX_PATH` (Docker sets it to the advisor runner wrapper) |
| `CODEX_ADVISOR_ISOLATION` | yes (Codex) | How the Codex advisor's host reads are contained: `runner` (the advisor runner, set in the Docker image; only accepted when `CODEX_ADVISOR_PATH` is the runner's client `advisor-codex`), `dedicated-user` (Commander runs as an OS user made for it; taken on the operator's word and shown as such in readiness) or `accept-host-reads` (the owner accepts that it can read this user's files). Unset or unknown: the Codex advisor reports "not configured" and does not run |
| `CLAUDE_ADVISOR_PATH` | no | Same for the Claude advisor; wins over `CLAUDE_PATH` |
| `CODEX_ADVISOR_MODEL` | no | Defaults to the CLI's configured model |
| `COMMANDER_ADVISOR` | no | Smoke script only (`packages/relay/scripts/smoke.ts`): `codex` (default) or `openai`. The server uses `AICOMMANDER_ADVISOR` (below) |
| `CLAUDE_ADVISOR_WORKDIR` | no | Working directory for the Claude advisor process (it has no tools); defaults to `CLAUDE_ORCHESTRATOR_WORKDIR` |
| `CLAUDE_ADVISOR_MODEL` | no | Defaults to the CLI's own model |
| `OPENAI_API_KEY` | only for `openai` | OpenAI Platform key (project-scoped, with a spend limit) |
| `OPENAI_ADVISOR_MODEL` | only for `openai` | Responses API model id. No default: it depends on the account. |
| `COMMANDER_ORCHESTRATOR` | no | `cli` (default, owner's Claude Code login) or `sdk` (Agent SDK + API key) |
| `CLAUDE_ORCHESTRATOR_WORKDIR` | yes | Directory Claude may read (an isolated checkout) |
| `CLAUDE_PATH` | no | Absolute path to the owner's `claude` binary; defaults to `claude` on PATH |
| `CLAUDE_ORCHESTRATOR_MODEL` | no | CLI: the CLI's default; SDK: `claude-opus-5-5` |
| `ANTHROPIC_API_KEY` | only for `sdk` | Anthropic Console key (dedicated workspace with a spend limit) |
| `CLAUDE_ORCHESTRATOR_CONFIG_DIR` | only for `sdk` | Native session store for resume, for example `<data root>/runtimes/claude-code` (0700) |

## Claude advisor

`ClaudeCliAdvisor` runs the owner's `claude -p` with **no tools** (`--tools ""`) and an enforced reply schema (`--json-schema`, `{action, text}`), plus the same isolation flags as the orchestrator (no settings, hooks or MCP servers, no API key). It can only answer or ask the orchestrator through the relay. Its native session is bound under runtime `claude-advisor`, separate from the orchestrator's `claude-code` binding.

## In the server

Set `AICOMMANDER_ADVISOR=claude` (the owner's Claude Code login, for Claude-only setups), `codex` or `openai` to enable it; `AICOMMANDER_ORCHESTRATOR` is `cli` (default) or `sdk`. The adapters read the variables above. Then an owner `chat` message in an **open** session that names no recipient, or only the advisor, goes through the relay: `POST …/messages` answers `201` as soon as the owner's message is stored, the advisor and orchestrator hops follow over the session's event stream, and a second message while one is running gets `409`. Messages to other recipients, and messages in paused sessions, take the plain store path. On startup the server reconciles every non-closed session (interrupted hops become `unknown`, never re-sent).

## Live check

Default path, no API keys (the owner's signed-in Codex and Claude Code CLIs):

```sh
CODEX_ADVISOR_WORKDIR=~/code/aiCommander CODEX_PATH="$(command -v codex)" CODEX_ADVISOR_ISOLATION=accept-host-reads \
CLAUDE_ORCHESTRATOR_WORKDIR=~/code/aiCommander CLAUDE_PATH="$(command -v claude)" \
npx tsx packages/relay/scripts/smoke.ts ~/.local/share/aicommander-smoke
```

Optional API path: `COMMANDER_ADVISOR=openai OPENAI_API_KEY=… OPENAI_ADVISOR_MODEL=… COMMANDER_ORCHESTRATOR=sdk ANTHROPIC_API_KEY=… …`.

It prints the full persisted transcript. It exits 0 only when the advisor answered **and** a Claude hop was delivered, 1 on failure, and 2 when it is not configured (nothing sent).

## What was verified

- 36 unit tests (`packages/relay/test`), including the Codex advisor protocol and the Claude CLI adapter (arguments, stdin prompt, stream parsing, resume, API-key refusal, exit errors with redaction, cancel kills the process, environment allowlist): the advisor function-call loop, budgets and failures; orchestrator options, environment isolation, credential-source refusal, results, cancellation and clipping; relay ordering, correlation, delivery states, resume binding, restart durability, not-configured and paused blocking, busy rejection, idempotent retry, crash reconciliation, and closed sessions.
- Real Claude Code CLI 2.1.332 through `ClaudeCliOrchestrator` (no API key, credential source `none`): it listed an empty working directory with `Glob`; a second request resumed the same session and recalled a word from the first; asked to create a file, it reported that it only has Read, Glob and Grep, and no file was created.
- Real Claude Agent SDK 0.3.332 with a deliberately invalid key: the SDK started, reported `apiKeySource: ANTHROPIC_API_KEY` (the policy check passed), reached the Anthropic API, and the adapter recorded `Claude run failed: Invalid API key`.
- Real OpenAI SDK: the build environment's proxy blocks `api.openai.com`, so the adapter recorded `could not connect`. A live OpenAI test has to run where that host is reachable.

## Not done yet

- HTTP/SSE endpoints (backend workstream). The backend should call `Relay.reconcile()` per session on startup, then `submit()` from the message POST handler, and stream the session's message log.
- Streaming advisor tokens and live Claude tool events to the UI. The orchestrator emits `session`, `tool_use` and `text` events, but they are not persisted yet.
- Work mode is the owner's standing permission for one project (below); a per-change approval step is not built.

## Change awareness and memory hand-over

- Every advisor answer and every orchestrator instruction carries a `resourceRefs` entry
  (`runtime.advisor` / `runtime.orchestrator`) naming the provider and model that handled it,
  e.g. `claude-code/default`.
- When the owner switches the advisor's provider or model in Agent Studio, the next exchange
  records a system message ("The advisor now runs on X (it was Y).") and the advisor's latest
  turn starts with a one-line Commander note saying so.
- When the orchestrator has no active native session for its current runtime (first hop after
  a provider switch) and the session has earlier conversation, the instruction starts with a
  "Commander context" brief: the last 10 chat messages from the durable log, clipped to about
  3000 characters. A model change within the same native session gets a one-line note instead.
  The stored instruction is exactly the text dispatched.
- `Relay.activeRole(sessionId)` says which role is working right now (`advisor` while it
  thinks, `orchestrator` during a hop); Agent Studio's "Working now" uses it.

## Accounts, MCP servers and project agents

- An Agent Studio assignment may name a managed account (`accountId`). The relay asks the
  registry for that account's env on every exchange (`envFor(role)`): `CLAUDE_CONFIG_DIR` /
  `CODEX_HOME` for a private sign-in profile, or an API key for the API providers. Only the
  variable that runtime needs is passed; values are never logged or stored in messages.
- Each account gets its own runtime name (`claude-code-acc-<id>`), so switching accounts
  starts a fresh native session, which receives the Commander context brief.
- An account that cannot be used (deleted, store locked) blocks the request with that reason;
  Commander never silently falls back to another account.
- MCP servers the owner enabled for the orchestrator are written to a private 0600 file per
  run (`--mcp-config`, with `--strict-mcp-config`) and pre-approved by server name. The
  advisor gets none: it is tool-less (Claude) or isolated from MCP (Codex).
- The project's own agents (`.claude/agents/*.md` from the last import) are offered to the
  Claude Code orchestrator as subagents (`--agents` file, `Task` tool), each on the model
  chosen in Agent Studio (or the file's `model:`), with tools narrowed to the orchestrator's
  read-only set. Delegations are recorded on the orchestrator's reply as `agent:<name>` refs,
  which the project agent map uses to show what each agent worked on. Agents assigned to a
  non-Claude provider are listed as not runnable, with the reason.

## Steering and work location: two halves of a project

A project has two kinds of files, and Commander keeps them apart.

**Steering** is the project's operational material: memory, notes, plans, decisions, runbooks.
It lives in Commander's data root (`projects/<id>/steering/`, one Markdown file per document
plus `index.json`) and is never written to the project's code or server.

- Two documents always exist: "Project memory" (the owner's standing facts and rules) and
  "Agent notes" (short facts the advisor asked to remember).
- Documents marked "share with agents" go to the advisor and the orchestrator as one block in
  front of their turn: at most 4000 characters per document and 8000 in total, owner memory
  first. The block starts with "Project facts" from Commander's own settings: the project's
  GitHub repository and its work location.
- The block is sent when a native session starts and again only when its fingerprint changes
  (recorded on messages as a `steering` ref), so it is not repeated on every turn.
- The reply protocol of the Claude Code and Codex advisors has a `remember` field. A non-empty
  value is appended to "Agent notes" (deduplicated, last 200 kept, square brackets and heading
  marks removed so a note cannot imitate Commander's own framing), the session gets a system
  message "Saved to project memory: ...", and the security log records it. Agent notes go back to the agents marked as the advisor's
  own notes, not as the owner's instructions. The owner can edit or delete any of them.
- A steering store that cannot be read never blocks a conversation.

**Work location** is where the project's code lives and where the orchestrator works
(`projects/<id>/settings/workspace.json`). Commander stores only this pointer.

- `local`: a folder on the machine Commander runs on. Its real path must be inside
  `AICOMMANDER_WORKSPACE_ROOTS` or `AICOMMANDER_IMPORT_ROOTS` (symlinks are resolved first).
- `ssh`: a folder on the project's own server. The orchestrator starts this machine's `ssh`
  client (`BatchMode=yes`, `StrictHostKeyChecking=yes`: its own keys and `known_hosts`, never a
  password prompt, an unknown host is refused) and runs that server's `claude` in the folder,
  under that server's own sign-in. Commander stores no key and no password. Every argument is
  single-quoted into one remote command line and the prompt goes on stdin. The project agents
  travel inline; MCP server configs (which can hold secrets) are not sent to another machine.
  The account's login shell there must be bash, zsh or sh. The command line, including the
  project agents' instructions, is visible to other users of that server in the process list, so
  keep secrets out of agent instructions.
- No location set: the adapter's default folder (`CLAUDE_ORCHESTRATOR_WORKDIR`), read-only. With
  neither, the orchestrator says the project has no work location yet.
- A location that cannot be used (folder gone, outside the allowed folders) fails the request
  with that reason. The request never runs in another folder instead.
- A native session is only continued in the place and under the terms it was created: moving the
  project, or switching read-only and work mode, starts a fresh session with the context brief.

**Continuing an existing orchestrator session.** A project can name a Claude Code session that
already exists in its work location (the one the owner works with in a terminal there; `/status`
in that session shows its id). The first orchestrator request of a Commander conversation then
runs `--resume <that id>` instead of starting a session, so the orchestrator answers with
everything it already knows. Rules:
- Only a session id is accepted. "The most recent session" is not offered: `claude --continue`
  silently starts a new session when the folder has none (checked against the real CLI 2.1.332),
  and Commander must never pass a new session off as the existing one.
- If the session cannot be continued (wrong id, wrong folder, another machine's sign-in), the
  request fails with that reason. Nothing is started in its place.
- When it worked, the conversation gets one notice: "The orchestrator continued the existing
  Claude Code session 0f3c1a2b …". The session itself is told that Commander joined and that
  requests now come from the owner's advisor.
- It runs under the project's access like any other request: read-only unless work mode is on.
- Setting or clearing the id changes the session terms, so a Commander conversation that began
  under the other setting gets the context brief instead of being moved silently.
- Close that session in the terminal first, and do not use it there while Commander continues it.
  A terminal that still has it open does not see Commander's turns, and the two copies drift apart.
- One writer at a time: every conversation of a project that continues the same session takes its
  turn, so two requests never append to its transcript at once.
- If the CLI answers from a different session id than the one named (a fork), the run is reported
  as failed and nothing is bound to that session; its text is kept for the owner to read.
- The whole earlier conversation of that session becomes context for the run, and its answers go
  to the advisor (and so to the advisor's provider). Do not hand over a session that holds things
  the advisor should not see.
- The CLI finds a session by id wherever it was started (checked against 2.1.332: an id from
  another folder was continued in this one). Commander cannot tell which folder a session came
  from, so the owner names a session that belongs to this project.
Verified with the real CLI 2.1.332: a session started by hand with a codeword was continued by id
with the same session id, and it recalled the codeword; an id that does not exist gave
"No conversation found with session ID".

**Access.** Read-only is the default: Read, Glob, Grep. Work mode adds Edit and Write inside the
folder (`--permission-mode acceptEdits`), and Bash only for the command prefixes the owner
listed (`--allowedTools "Bash(<prefix>:*)"`). Anything else needs a prompt that a headless run
cannot answer, so it is denied (verified against the real CLI 2.1.332: an edit inside the folder
succeeded, a write outside it was denied, a listed command ran, an unlisted one was denied).
The command list is a limit, not a sandbox. A listed command runs with the rights of the user
Claude Code runs as in that place, and once edits are allowed a command that runs the project's
own code (`npm test`, `make`, a git hook behind `git commit`) runs whatever those files say. Text
the orchestrator reads (repository content, an agent note) can try to steer it there. Use work
mode only where Claude Code runs as an OS user or container made for that project, the same rule
as for the advisor, and list only what you would run yourself.
Work mode needs both `AICOMMANDER_ORCHESTRATOR_WRITES=1` on the server and "work mode" on the
project. The emergency stop (Backup & Recovery) turns every project back to read-only while it is
on. The API-key orchestrator (`anthropic-api`) is read-only and local only; it says so plainly.

## Team members as delegates

Workers added in Agent Studio run as subagents of the Claude Code orchestrator (`worker-<id>`),
in whichever project it is working on, with their own instructions and the Claude Code model
chosen for them. They have the orchestrator's tools and nothing more. A delegation is recorded on
the orchestrator's reply (`agent:worker-<id>`), which is how Agent Studio shows where a worker
worked. A worker assigned to a non-Claude provider is shown as not runnable, with the reason.
