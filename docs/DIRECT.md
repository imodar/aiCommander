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

1. Find the user that owns the tmux server in the container: `docker exec lane1 tmux ls`, or with
   `-u <user>` until it lists `orch` and `tl`.
2. In Commander: Command Room → Direct → server icon → *In a container*, id `lane1`, container
   `lane1`, user as found, tick *Use sudo*. Add it.
3. Install the two sudoers lines the panel shows, as root: `visudo -f /etc/sudoers.d/aicommander-direct`.
   These lines let Commander's user type into tmux in that container, which is the
   whole point. They allow nothing else.
4. Open `orch`. Your other terminals stay attached. tmux sizes the window to the most recently
   active client.

## API

| Route | |
|---|---|
| `GET /api/direct/projects/:pid` | sources and their sessions (Commander's own first) |
| `POST /api/direct/projects/:pid/sessions` | `{accountId, title}` start Claude Code in the project's folder |
| `DELETE /api/direct/sessions/:id` | end a Commander-started session (its process stops) |
| `GET/PUT /api/direct/sources` | session sources (owner settings) |
| `POST /api/direct/attach` | `{source, session, cols, rows, readOnly, projectId}` → `{id, readOnly}` |
| `GET /api/direct/attach/:id/stream` | SSE: `ready`, base64 output chunks, `exit` |
| `POST /api/direct/attach/:id/input` | `{data, message?}` keys (and the composer message for the log) |
| `POST /api/direct/attach/:id/resize` | `{cols, rows}` |
| `DELETE /api/direct/attach/:id` | detach (the session keeps running) |
