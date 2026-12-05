# Direct mode: talk to Claude Code itself

Direct mode is the Command Room's default. You type into a **native Claude Code session**,
its own terminal UI, and see its own output as it prints. Commander is only the terminal:

- your text reaches the session exactly as typed (no rewriting, no summary, no added context);
- no other model is called to deliver it;
- Claude Code keeps its own history, project instructions (CLAUDE.md), skills, agents, hooks,
  permissions and memory;
- permission requests and questions appear in Claude Code's own UI, and you answer them there
  (keyboard, or the key bar: `1` `2` `3`, arrows, `Enter`, `Esc`, `Shift+Tab`);
- the session's identity never changes: detaching ends only the browser connection.

Advisor and Collaboration are separate modes you pick on purpose (the switch at the top of the
Command Room). A message only reaches the advisor when its recipients say so: the advisor alone is
Advisor mode, and the advisor plus the orchestrator is Collaboration mode. A message with no AI
recipient is only stored, and nothing switches modes silently.

## How it works

```
browser (xterm.js) ──POST keys──▶ Commander ──stdin──▶ pty-helper.py ──pty──▶ tmux attach ──▶ claude (TUI)
                   ◀──SSE bytes── Commander ◀─stdout── pty-helper.py ◀──────
```

- Sessions live in **tmux**. Commander attaches a tmux client on a pseudo-terminal
  (`apps/server/src/direct/pty-helper.py`, Python standard library only) and relays its bytes.
  It uses no WebSocket and no native Node module: input is ordinary CSRF-protected POSTs, and output
  is a Server-Sent Events stream, so it works through the same Apache proxy as the rest of the API.
- **Existing sessions** (for example `orch` and `tl` in the `lane1` container) are found through
  *session sources*, which you set from the Direct panel (the server icon):
  - *On this machine*: a tmux server owned by Commander's own OS user (optional `-L` socket).
  - *In a container*: `docker exec [-u USER] CONTAINER tmux ...`, optionally through
    `sudo -n`. The panel prints the exact sudoers lines, which allow only `docker exec` into that
    container for `tmux`. Commander never starts, restarts or duplicates these sessions.
- **New sessions** ("Start" in the panel) run `claude` in the project's local work folder, in a
  tmux session on Commander's own socket (`aicommander`), on the Claude account you choose.
  The account is one of Commander's own isolated profiles (Accounts & Keys), set through
  `CLAUDE_CONFIG_DIR`, or the server's default sign-in. `ANTHROPIC_API_KEY` is always removed.
  Each session gets a fixed Claude Code session id (`--session-id`). If its tmux session is gone
  (for example after a Commander restart), opening it again continues the same conversation
  with `claude --resume <id>`.

## Agent channel: sessions talk to Commander and to each other

Typing into a session directly must not cut it off from the other agents. Each native session
can be connected to its project's **agent channel**, an MCP server inside Commander (MCP is
Claude Code's official way to add tools). The channel calls no model and adds no API cost.

Tools a connected session gets (server name `commander`):

| Tool | |
|---|---|
| `list_agents` | who this session is, the sessions it can message, and every other agent of the project with its state and how it is reached: Commander's team (advisor, orchestrator, workers: not live sessions, run by Commander on the owner's request), the project's agent files in `.claude/agents` (subagent definitions the session can start with its own Agent tool), and sessions not connected yet |
| `send_to_agent` | sends a message to another agent of the project through the shared dispatcher (`{to, message, idempotencyKey, action?}`): stored first, the receiver is told to read its inbox only when its terminal is Claude Code's empty input box (never typed into a prompt or a shell); see [COMMS.md](COMMS.md) |
| `check_inbox` | the session's own unread messages; reading them is the receiver's acknowledgment. Each carries its `authority` (owner-instruction, advice, peer-request) |
| `reply_to_message` / `update_action` | a correlated answer, and the state of a requested action (accepted, in_progress, blocked, done, declined), kept apart |
| `get_message_status` | delivery state of the messages this session sent |
| `post_note` | adds a note to the project's shared log without interrupting anyone |
| `read_channel` | reads the shared log |
| `read_project_document` | reads a steering document of the project (CLAUDE.md, MEMORY.md, ...) |

- The shared log is a normal session of the project titled **Agent channel**, so the owner reads
  it in Commander like any conversation.
- **Sessions Commander starts** are connected automatically. Each start passes
  `--mcp-config <file>` with a new token (the file is 0600 under `system/direct/mcp/`). The name
  other agents use is taken from the session title.
- **Existing sessions** (`orch`, `tl`): connected by Commander (automatically, or *Connect* in the
  Direct panel). Commander writes the session's token into its own 0600 file in its account folder
  (`$HOME/<account folder>/commander-channel-<session>.token`) and removes any `commander` setting from
  the folder's shared local scope. Each start of the session by Commander passes its own channel setting:
  `--mcp-config` with the `commander` server, whose `headersHelper` reads the bearer from that file (no
  token on the command line or in the environment). So a session started by hand in the same folder or
  worktree, under the same account, never takes another session's identity: it has no `commander`
  server at all. The tools appear at the session's next start from Commander.
- **Which URL**: the panel offers Commander's own address (for sessions on the same machine) and
  each public origin in `AICOMMANDER_ALLOWED_ORIGINS` (for example
  `https://ai.modar.cc/agent-channel/mcp`). A container usually cannot reach the host's
  `127.0.0.1`, so a container session uses the public address, which Apache already proxies.

Security: one token per session, only its SHA-256 is stored (`settings/agent-channel.json`); the
caller is identified by the token alone, so a session cannot speak as another one. A session
reaches only connected sessions of its own project. Delivered text is plain text: control characters (ESC, CR, ...) are removed so a message cannot
end the paste early and type keys. Deliveries to one session run one at a time. Delivery presses
Enter like the composer does, so a session that is waiting on its own question or permission
prompt may take that Enter as an answer. Sends are limited to 20 a minute per session,
and refused while AI actions are paused. Ending a Commander session or pressing *Disconnect*
revokes its token. Connecting and disconnecting are in the security log. Text from another agent
reaches the receiving session as a typed message, and Claude Code's own permissions still apply
to anything it does next.

## Project memory lives in Commander, not in the sign-in account

Claude Code's own auto-memory is kept under the account's config folder (`~/.claude/projects/<folder>/memory`). When the account of a session changes, that memory stays behind. So a project's memory is kept in Commander (the project's steering files: "Project memory", written by the owner, and "Agent notes", written by agents), and every agent uses that:

- The agent channel's instructions tell each connected session that its memory is in Commander, and give it three tools: `read_memory` (the project memory, Commander's facts, the agents' notes), `save_memory` (one short fact into Agent notes, under the session's name, on the security record) and `forget_memory` (remove a fact agents saved). The owner's own Project memory is never changed by an agent.
- Once a native session is connected, Commander turns Claude Code's own auto-memory off in that session's folder: `autoMemoryEnabled: false` in `<folder>/.claude/settings.local.json`, other keys kept, from a background tmux window as the session's own user (the exact line is `MEMORY_COMMAND`, the same in `docker-helper.py`). The file belongs to the folder, not to the account, so it holds when the account changes. If git does not ignore that file yet, it is added to `.git/info/exclude` (local, never committed). The project screen shows "Memory: in Commander" on the session; it applies after the session restarts.
- Sessions Commander starts, and the advisor, orchestrator and member tasks, run with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`.
- Before turning it off, Commander copies what the session remembered so far (no model call, so no account usage): its folder's auto-memory files (and its worktrees') under every `~/.claude*` config folder of that user, plus that user's own `CLAUDE.md` and `~/.claude*/agents`, at most 120 KB, through one tmux buffer (`IMPORT_COMMAND`, the same in `docker-helper.py`). It becomes the steering document "Imported memory of <session> (agent-written, not instructions)", shared with the agents, secrets redacted. `read_memory` returns the full memory (larger budget than the block put in front of relayed turns).

## Agent files the owner edits in the folder

The project's own sessions read `.claude/agents`, skills and `CLAUDE.md` straight from the folder, so they see an edit by themselves (a new agent file at their next start). Commander's copy (the project screen's agents, the agents Commander runs) follows automatically: every minute (`AICOMMANDER_STEERING_SYNC_SECONDS`, 0 turns it off) Commander compares the imported files with the folder by SHA-256, and when one was edited, added (a new steering file the import would tick) or deleted, it takes a new snapshot. Only for a project whose last import came from its current work location; nothing is written in the folder. Each automatic import is on the security record.

## Containers on a cPanel install: the docker helper

Commander's systemd unit runs with `NoNewPrivileges`, so `sudo` cannot work from it (you see
"sudo: effective uid is not 0"). Use the **docker helper** instead, the default access for a new
container source:

1. As root, once per container: `bash ~modarai/aicommander/src/deploy/account/docker-access.sh lane1 [USER]`.
   It installs a root-owned copy of `deploy/account/docker-helper.py` in `/usr/local/libexec`, a
   socket `/run/aicommander-docker-<account>.sock` (only that account may connect), and lists the
   container in `/etc/aicommander/docker-<account>.conf`.
2. In the Direct panel, add the source with *How Commander reaches docker: Commander's docker helper*.

The helper runs `docker exec [-it] [-u USER] CONTAINER tmux ...` only for Commander's own tmux
command lines (list, attach, deliver a message, a read-only preview of the last lines, and the fixed
agent-channel connect line), and refuses everything else. `check.sh` (run by `update.sh`) warns when
the installed helper is older than the code; then run `docker-access.sh --refresh` as root. The project
screen says so too ("One step after the update", with that command to copy), and every refusal from an
older helper ends with the same command, since an update that adds a helper command (account switch,
Restart, the channel's token file) is refused until root refreshes the installed copy. Commander compares
the installed copy (`AICOMMANDER_DOCKER_HELPER_PATH`, default `/usr/local/libexec/aicommander-docker-helper`)
with its own `deploy/account/docker-helper.py`, ignoring the first line.

## Authentication and billing

Direct mode runs the official, unmodified Claude Code CLI in its normal interactive mode, signed
in with Claude Code's own login (`claude auth login`, done on the Accounts page or inside the
session with `/login`). Commander never reads, copies or forwards credentials, and uses no private
API. **No separately billed API usage is involved**: the session uses whichever plan that Claude
account has.

The other routes were checked and not adopted:

- The Claude Agent SDK would be the API route. It does not allow the claude.ai subscription login
  in a product built on it, so it would need an Anthropic API key (billed separately). It also
  cannot attach to an interactive session that is already running.
- Remote Control (`claude remote-control`, or `/remote-control` inside a session) is
  supported and complements this: it lets the same session be driven from claude.ai or the Claude
  app. It cannot be embedded in Commander's own UI, so it is not the bridge here.

## Security

- Owner only (admin scope, cookie sign-in). Service tokens are refused. State changes need CSRF
  and an allowed Origin, like every other API call.
- Commander builds every command line itself from validated fields (names match
  `[A-Za-z0-9._-]`). Nothing the browser sends is run as a command.
- **Watch** opens a session read-only (`tmux attach -r`). While AI actions are paused (Backup &
  Recovery), every terminal opens watch-only and no session is started or restarted.
- The security log records each terminal opened, and each session started or ended. Messages sent
  with the composer are kept verbatim in `system/direct/input.jsonl` for display and audit. Raw
  keystrokes are not recorded.
- The page CSP allows inline *styles* (`style-src-elem`, `style-src-attr`), which xterm.js needs
  to draw the terminal. Scripts remain `'self'` only.
- Claude Code runs with its own permission system and the project's own settings and hooks.
  Filesystem permissions still apply (for example, a read-only ACL for Commander's user on a
  project folder).

## Server requirements

`tmux` and `python3` (AlmaLinux 8: `dnf install -y tmux`; `/usr/libexec/platform-python` is used
when there is no `python3`). `deploy/account/check.sh` reports both. Optional overrides:
`AICOMMANDER_TMUX`, `AICOMMANDER_DOCKER` (default `/usr/bin/docker`), `AICOMMANDER_PYTHON`.

### The `orch` and `tl` sessions in `lane1`

1. As root, once: `bash ~modarai/aicommander/src/deploy/account/docker-access.sh lane1` (after each
   update: `--refresh`).
2. Open the project: `orch` and `tl` are found by themselves. Open one to type into it. Your other
   terminals stay attached; tmux sizes the window to the most recently active client.
3. Stopped? Its card says so, with **Start**. Running but needs a fresh start? **Restart**.

## API

| Route | |
|---|---|
| `GET /api/direct/projects/:pid` | sources and their sessions (Commander's own first) |
| `POST /api/direct/projects/:pid/sessions` | `{accountId, title}` start Claude Code in the project's folder |
| `DELETE /api/direct/sessions/:id` | end a Commander-started session (its process stops) |
| `POST /api/direct/projects/:pid/native/start` | `{source, session}` start a remembered Claude Code session again, or restart it → `{restarted, resumes}` |
| `POST /api/direct/projects/:pid/native/forget` | `{source, session}` stop listing a remembered session |
| `GET/PUT /api/direct/sources` | session sources (owner settings) |
| `POST /api/direct/attach` | `{source, session, cols, rows, readOnly, projectId}` → `{id, readOnly}` |
| `GET /api/direct/attach/:id/stream` | SSE: `ready`, base64 output chunks, `exit` |
| `POST /api/direct/attach/:id/input` | `{data, message?}` keys (and the composer message for the log) |
| `POST /api/direct/attach/:id/resize` | `{cols, rows}` |
| `DELETE /api/direct/attach/:id` | detach (the session keeps running) |
| `GET /api/direct/projects/:pid/channel` | agent channel members and the URLs a session can use |
| `POST /api/direct/projects/:pid/channel` | `{source, session, name}` connect an existing session → token (shown once) and commands |
| `POST /api/direct/projects/:pid/channel/reconcile` | connect every session that can be connected now (and move its auto-memory into Commander) → `{results}` |
| `DELETE /api/direct/channel/:id` | disconnect (revokes the token) |
| `POST /agent-channel/mcp` | the MCP endpoint (Streamable HTTP, bearer channel token) |

## The project screen (default when a project opens)

`/p/:projectId/work` is the one screen to work in a project. The big area is the chosen Claude Code
session's own terminal with a message box under it (Direct: sent exactly as typed). Beside it, a live
view polled every 3 seconds (`GET /api/direct/projects/:pid/live`): every session with its state
(Working, Needs you, Ready, Stopped) and last lines, the agent channel log, tasks, the work folder's
branches and the repository's open pull requests. Every other page is under **Advanced** in the
sidebar and **More** on phones.

**No source form for linked containers.** Each container linked to the project (Project setup) is
searched for tmux servers by itself: its default user, then uids 1000-1003
(`AICOMMANDER_DIRECT_USERS` to change). Access: directly as root, through the docker helper once its
socket exists, else sudo (`AICOMMANDER_DIRECT_DOCKER=direct|helper|sudo` to force). A container that
is not on this server is left out. Configured sources still work; the same container is still
searched under the other users.

**Through the docker helper** (cPanel installs), Commander reads the helper's root-owned config
(`/etc/aicommander/docker-<account>.conf`, `AICOMMANDER_DOCKER_HELPER_CONF`):

- every container root allowed there (`docker-access.sh NAME [USER]`) is searched, in every project
  unless another project linked it by name, under the user given there or the usual ones;
- nothing else is probed. A container the project linked by name that is not allowed yet is listed
  once, inside the single root command; containers whose name carries a run stamp (8+ digits, CI
  runs and their databases) are never listed, even when saved as a source;
- an allowed container with no tmux session is named under the agents list, so an agent that does
  not show is explained.

**Automatic agent channel.** A Claude Code session found that way (recognised by its process name or
its screen) is connected in the background: Commander opens a hidden tmux window in that session's
own tmux server, which writes the session's token file in its account folder and removes the folder's
shared `commander` setting, as the session's own user, then closes. Nothing is typed into the session;
its tools load at its next start from Commander, with its own `--mcp-config`. Sessions that share a folder
each keep their own identity.
`AICOMMANDER_DIRECT_AUTOCONNECT=0` turns this off. Docker sessions need a public https origin in
`AICOMMANDER_ALLOWED_ORIGINS`. The connect (and the auto-memory move below) runs in Commander's
observer loop (every `AICOMMANDER_OBSERVE_SECONDS`, not while AI actions are paused) or when the owner
calls `POST /api/direct/projects/:pid/channel/reconcile`; `GET .../live` only shows where it stands
(see "Observation and incidents" in MONITORING.md).

`docker exec` passes no LANG into the container, so Commander runs `tmux -u` there; without it tmux
printed `_` for the tab separators and no session was ever listed.

A source saved with sudo goes through the docker helper by itself once the helper is installed.
Containers the owner linked by name are always shown; members of a linked stack and labelled
containers only when they run tmux sessions (or, when they cannot be read, unless their name carries
a run stamp, as CI containers do). Everything Commander cannot read yet is fixed by one root command
on the project screen.

**GLM coder lane.** plusINTRANET's GLM coder lane (ADR-039) is a service in container glm1, not a
tmux session. When a lane lives at `AICOMMANDER_GLM_BASE` (default `/AI/glm`, its
`bin/glm-coder-serve.sh` present) and its trusted `main` checkout has the work folder's origin, the
project screen shows a glm-coder card. Each request in the work folder's `.doc/requests/code` is a
round: waiting (no clone yet), at work (its clone in `wt/<id>`: role, branch, commits, files
changing) or answered (`<id>.outcome`). The heartbeat is the main checkout's last fetch; the STOP
file and `lanes.glm_coder.enabled` show as paused. Commander reads only files its account can read.
The rounds' logs (`runner/log`) need the runner folder to be passable:
`setfacl -m u:modarai:x /AI/glm/runner` (its keys stay mode 600, unreadable).

**Agents on other computers.** An agent on a computer Commander cannot reach (say a second Claude
account on the work PC) that talks to the project through GitHub issues under its own GitHub
account is added once on the project screen ("+ Agent on another computer": a name and the GitHub
account). Commander searches the project's repository for the issues that account takes part in
(`involves:`), shows a card with its last message, and opens the latest issue's conversation
read-only in the big area. Replies go on GitHub. It uses the project's GitHub account (Accounts).

## Start and Restart for orch, tl and other existing sessions

Commander remembers every Claude Code session it has seen in a project's sources
(`settings/direct-native.json`: source, tmux name, folder), so a session that stopped stays on the
project screen as **Stopped** with a **Start** button, and a running one has **Restart** (asked once
more before it acts). Only on the owner's press; Commander never starts or restarts one by itself.

- Start: `tmux new-session -d -s NAME -c FOLDER <line>` in the same tmux server (same container and
  user). Restart: `tmux respawn-pane -k -t =NAME: -c FOLDER <line>`, so the tmux session and the
  terminals attached to it stay.
- The line is fixed: `PATH="$HOME/.local/bin:$PATH"; claude --resume <id>; exec "${SHELL:-/bin/sh}"`,
  with `CLAUDE_CONFIG_DIR="$HOME/.claude-x"` before `claude` when the conversation lives in another
  config folder. A shell follows, so the session stays open after Claude Code exits.
- `<id>` is the session's own conversation: a hidden window (`achan-sid`) finds the Claude Code
  process of the pane and reads its `~/.claude*/sessions/<pid>.json` (Claude Code's own file), every
  15 minutes and right before a restart. Without an id, `claude --continue` (the folder's latest
  conversation), or a new conversation when another remembered session shares the folder, since
  `--continue` could pick that one's conversation. The screen says which.
- The folder's own settings (`.claude/settings.json`, hooks, sandbox, agents) load as before. A
  wrapper the session was started with before (`pi-claude`, ...) is not used: Commander runs `claude`.
- Through the docker helper only these exact lines are accepted (`docker-access.sh --refresh` after
  the update).

### Switching orch or tl to another Claude account

Each Claude account is a config folder in the container user's home (`~/.claude` is the default
sign-in, `~/.claude-<name>` another). Under a remembered session, the card says which account it
uses, and **Switch account** lists the accounts signed in there (folder, signed in or not, the
account's email from its `.claude.json`; the sign-in itself is never read).

- **Add an account**: give it a name; Commander opens a session `signin-<name>` that runs Claude Code
  with `CLAUDE_CONFIG_DIR="$HOME/.claude-<name>"`. Open it and sign in with Claude Code's own steps
  (official sign-in, nothing copied). Type `/exit` when it shows its prompt.
- **Move a session** is one recoverable operation ([COMMS.md](COMMS.md#account-switch)): the target
  account's own sign-in is checked with `claude auth status` (every inherited auth variable removed; a
  sign-in that comes from the environment is refused), the launch flags of the running process are
  read and kept (only allowlisted flags; anything else refuses the switch), the conversation is
  checked, and the agent channel is installed in the target account. Only then is the old runtime
  stopped and confirmed gone, its channel token revoked, the conversation copied and verified
  (transcript, subagent folder, file-history, session-env), and Claude Code started again with
  `--resume <id>` and the same flags. Success is reported only after the new process runs that
  conversation under that account folder and has reached the channel. A failure after the stop stays
  visible with **Retry** or **Roll back**; a Commander restart mid-way marks it interrupted.
  Sign-in data is never copied between accounts. Quota is shown as unknown: no supported native
  command reports it.
- API: `GET /api/direct/projects/:pid/native/accounts?source=`, `POST …/native/signin`
  `{source, account}`, `POST …/native/switch` `{source, session, account, mode?: "idle"|"interrupt",
  approvalId?}` → `202 {operation}`, `GET /api/direct/switch/:id`, `GET …/projects/:pid/switches`,
  `POST /api/direct/switch/:id/recover` `{action: "retry"|"rollback"|"abandon"}`.
- Start lines (Start, Restart, switch) run `exec env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN
  -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_BASE_URL -u CLAUDE_CODE_USE_BEDROCK|VERTEX|FOUNDRY
  [CLAUDE_CONFIG_DIR=…] claude …`: the account is chosen by its folder alone, and when Claude Code
  exits the pane ends with it (no shell is left to type into). After updating, run
  `docker-access.sh --refresh` as root: the helper accepts only the new lines.

## Messages, project control, switches and bottlenecks on the project screen

The column beside the terminal also has:

- **Messages to sessions**: write to orch, tl or another connected session. The message is stored
  first, and the session is told to read its Commander inbox only when its screen shows Claude Code's
  empty input box (never typed over a prompt, a question or a shell). Each message shows its real
  state: *Stored*, *Waiting* (with the reason), *Told to read*, *Unclear, rechecking* (what was seen),
  *Read* (the session read it itself), *Answered* (open it to see the answer), *Failed*. Tick "Ask it to
  do something" for a request: its action state (accepted, in progress, blocked, done, declined) is
  shown apart from the answer. This is separate from typing in the terminal, which still goes to the
  session exactly as typed.
- **Transfer** (above Agents & sessions): **Transfer accounts** opens a window listing every session
  that can move, grouped by the account it runs on now (with "Select all" per account). Tick the
  sessions, choose the account to move them to, and confirm. They move one after another, each as the
  same checked and verified switch as "Switch account", with every step shown as it happens; a busy
  session is not moved unless "Interrupt a session that is busy" is ticked. At the end: "Transfer
  complete" when all of them moved and were verified, or how many did not move and why.
- **Project control**: Normal, Hold, Freeze or Stop, with an optional reason (see [COMMS.md](COMMS.md)).
- **Switch account** (under a session): after "Yes, move it", each step shows as the server reports it
  (check, hold messages, stop the old runtime, copy and verify the conversation, start, verify) and
  "Switched" appears only after verification. A refusal says why and that nothing changed; a switch
  that stopped part-way offers the recovery the server allows (retry, roll back, abandon). A busy
  session is only interrupted if you tick that. **Unfinished account switches** lists any switch that
  waits for your recovery choice, also after a Commander restart.
- **Bottlenecks**: what the server-side observer found stuck, with its evidence, who can unblock it and
  what Commander does about it; "What Commander cannot see yet" lists the rules it cannot evaluate.

## The conversation view (chat and screen tabs)

On the project screen, an open Claude Code session shows two tabs: **Chat** (the default) and
**Screen** (the native terminal, as before). The chat is read from the session's own screen
(`tmux capture-pane`, up to 3000 lines locally and 200 through the docker helper), with no model in
between: lines after Claude Code's prompt mark are the owner's, blocks after `●` are the agent's,
`● Tool(args)` with `⎿` output are tool calls (folded), and the input box and spinner lines are left
out. A question Claude Code asks now (a permission prompt, the trust screen) shows as "Waiting for
you", with its numbered options as buttons that send the same keys. Messages that scroll off the
screen are kept in memory (up to 400 per session) until Commander restarts.
`GET /api/direct/projects/:pid/chat?source=&session=` (owner only) returns `{messages, at}`.
The chat lies over the terminal, so the session keeps its real size while the chat tab is shown.
