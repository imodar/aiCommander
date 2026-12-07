# Ask Commander (the secretary) and the live agent tree

## What goes through the secretary

Only requests written in the project screen's **Ask Commander** box. A Claude Code terminal, its composer,
VS Code, or a session working on its own are untouched: nothing is held, queued, rewritten or routed there.

A small model (Haiku by default, Sonnet optional) reads the request together with the live agent tree and
the earlier requests, and decides at once:

| Route | When | What Commander does |
|---|---|---|
| `answer` | status, progress, "what is orch doing?" | answers from the live state; nobody is interrupted |
| `research` | a question about the code that changes nothing | a read-only Claude Code run (Read/Glob/Grep) in the project folder, beside the others |
| `new_session` | new work that does not need a running agent's context | starts a normal Claude Code session in Commander's tmux with `--model` and the request as its first prompt; open it like any other session |
| `to_agent` | names an agent, or changes/continues the work an agent has in hand | delivers it through the dispatcher; the card shows when the agent is busy |

The secretary also picks the model for research and new sessions: haiku for trivial work, sonnet by default,
opus for large, risky, architectural or hard-debugging work. A made-up agent name becomes its own session.
The owner can choose the route and model by hand in the same box, and send a failed or waiting request again.

Parallel runs (research runs, and secretary sessions still working) are capped per project
(default 2, 0-8, the settings button in the box). Past the cap a request shows "Waiting for a free slot"
and starts by itself when one frees. Parallel sessions use the same subscription limits as everything else.

Every model call goes through the signed-in Claude Code CLI (subscription sign-in, `ANTHROPIC_API_KEY`
removed; an API-key credential is refused). Nothing is billed separately.

Files: `settings/secretary.json` (model, cap, account), `system/secretary/<project>.json` (the last 300
requests). A request cut off by a restart is marked failed with "send it again".

API (owner only): `GET/POST /api/secretary/projects/:pid/requests`, `POST …/requests/:id/redo`,
`GET/PUT /api/secretary/settings`.

## Live agent tree ("Who is doing what")

`GET /api/direct/projects/:pid/tree`: every Claude Code session of the project and each of its subagents
(nested by parent), with the task it works on (the session's title, or the subagent's description), the
to-do step in progress, its last tool and model, and whether it is working, idle or done.

Read passively from Claude Code's own files, never with hooks:
`<config>/projects/<key>/<session>.jsonl`, `<session>/subagents/**/agent-<id>.jsonl` and `agent-<id>.meta.json`.
Commander's own sessions are read directly (only what was appended since the last look). Sessions in another
tmux server (orch/tl in a container) are read with one fixed read-only line, `ACTIVITY_COMMAND`
(direct/tmux.ts), run in a hidden window. The root docker helper accepts exactly that line, so after deploying
this version run once as root: `bash ~modarai/aicommander/src/deploy/account/docker-access.sh --refresh`
(the project screen shows the same command until it is done). Claude Code sessions in the container that run
outside tmux (VS Code) are shown too.
