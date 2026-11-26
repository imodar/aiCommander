# Advisor → Claude relay (workstream D, slice 2)

Status: implemented and tested with fake providers. The Claude path has also been run against the real Agent SDK and Anthropic API up to authentication (see "What was verified"). **Not yet run end to end with real keys.**

## Advisors

| Advisor | Runtime | Auth | How it consults Claude |
|---|---|---|---|
| `CodexAdvisor` (**default**) | Owner's installed Codex CLI through the Codex SDK (`codex exec`) | Whatever login the CLI holds, e.g. Sign in with ChatGPT. No API key. Commander never opens the CLI's credential file; `probeLogin()` only runs `codex login status`. | Structured output `{"action":"ask_orchestrator"|"answer","text":...}`; the relay dispatches each request |
| `OpenAIAdvisor` (optional) | Responses API | OpenAI Platform API key | `ask_orchestrator` function tool |

The Codex thread is `read-only`, `approvalPolicy: never`, with no network and no web search. Only allowlisted environment variables reach the CLI. Its thread id is bound to the platform session (`runtime: codex`) and resumed, so the advisor keeps one persistent conversation per session. Orchestrator replies reach it fenced and labelled as untrusted data.

**Existing plusINTRANET orchestrator: not connected yet.** `ClaudeOrchestrator` starts its own isolated, read-only Claude session. It is a test double for the path, **not** the existing orchestrator, and is never presented as one. Reaching the running orchestrator needs a supported mechanism discovered on the server (a factory inbox/bridge, or Claude Code channels with the owner's approval to restart it once).

## Flow

```text
owner ──chat──▶ OpenAI advisor ──ask_orchestrator──▶ Claude orchestrator
  ▲              (Responses API)    (function tool)     (Agent SDK, read-only)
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

- **Credentials.** The advisor uses an OpenAI Platform API key. The orchestrator uses an Anthropic Console API key, and the run is **aborted** if the SDK reports any other credential source (for example a claude.ai login). Anthropic does not allow subscription login in products built on the Agent SDK.
- **Claude is read-only in this slice.** `tools: [Read, Glob, Grep]`, `permissionMode: "dontAsk"`, no MCP servers, `settingSources: []` (no hooks, settings or CLAUDE.md auto-loaded from disk), and a dedicated `CLAUDE_CONFIG_DIR`. The subprocess environment is **replaced**: only `PATH`, `HOME`, `CLAUDE_CONFIG_DIR`, `ANTHROPIC_API_KEY` and a client tag are passed through. The working directory should be an isolated checkout.
- **Bounded.** At most 3 orchestrator calls and 6 advisor rounds per owner message, 12 Claude turns, $1 Claude budget and 10 minutes per call, 20 minutes per request. One request per session at a time (`RelayBusyError`). The owner can cancel.
- **No fake success.** A missing key or model reports `not_configured`, records a visible system notice, and contacts nobody. Provider errors are recorded as `failed` with a reason that never includes request bodies or headers.
- **Paused projects** keep the owner's messages but dispatch nothing. Closed sessions refuse new messages (store rule).
- **No duplicate side effects.** A message goes durably to `dispatched` *before* the provider call. On startup, `Relay.reconcile()` marks anything still `persisted` or `dispatched` as `unknown`, with the reason, and **never re-sends it**. A client retry with the same message id is recognised and not run twice.

## Configuration

Set these through the deployment's secret store. Never put them in the repository or the chat.

| Variable | Required | Purpose |
|---|---|---|
| `CODEX_ADVISOR_WORKDIR` | yes (Codex) | Read-only working directory for the advisor |
| `CODEX_PATH` | no | Owner's `codex` binary; defaults to the SDK's bundled CLI |
| `CODEX_ADVISOR_MODEL` | no | Defaults to the CLI's configured model |
| `COMMANDER_ADVISOR` | no | `codex` (default) or `openai` |
| `OPENAI_API_KEY` | only for `openai` | OpenAI Platform key (project-scoped, with a spend limit) |
| `OPENAI_ADVISOR_MODEL` | only for `openai` | Responses API model id. No default: it depends on the account. |
| `ANTHROPIC_API_KEY` | yes | Anthropic Console key (dedicated workspace with a spend limit) |
| `CLAUDE_ORCHESTRATOR_WORKDIR` | yes | Directory Claude may read |
| `CLAUDE_ORCHESTRATOR_CONFIG_DIR` | yes | Native session store for resume, for example `<data root>/runtimes/claude-code` (0700) |
| `CLAUDE_ORCHESTRATOR_MODEL` | no | Defaults to `claude-opus-5-5` |

## Live check

```sh
OPENAI_API_KEY=… OPENAI_ADVISOR_MODEL=… ANTHROPIC_API_KEY=… \
CLAUDE_ORCHESTRATOR_WORKDIR=/srv/checkouts/aicommander \
npx tsx packages/relay/scripts/smoke.ts /path/to/data-root
```

It prints the full persisted transcript. It exits 0 only when the advisor answered **and** a Claude hop was delivered, 1 on failure, and 2 when it is not configured (nothing sent).

## What was verified

- 20 unit tests (`packages/relay/test`): the advisor function-call loop, budgets and failures; orchestrator options, environment isolation, credential-source refusal, results, cancellation and clipping; relay ordering, correlation, delivery states, resume binding, restart durability, not-configured and paused blocking, busy rejection, idempotent retry, crash reconciliation, and closed sessions.
- Real Claude Agent SDK 0.3.332 with a deliberately invalid key: the SDK started, reported `apiKeySource: ANTHROPIC_API_KEY` (the policy check passed), reached the Anthropic API, and the adapter recorded `Claude run failed: Invalid API key`.
- Real OpenAI SDK: the build environment's proxy blocks `api.openai.com`, so the adapter recorded `could not connect`. A live OpenAI test has to run where that host is reachable.

## Not done yet

- HTTP/SSE endpoints (backend workstream). The backend should call `Relay.reconcile()` per session on startup, then `submit()` from the message POST handler, and stream the session's message log.
- Streaming advisor tokens and live Claude tool events to the UI. The orchestrator emits `session`, `tool_use` and `text` events, but they are not persisted yet.
- Write-capable Claude tools, which need approvals (slice 5).
