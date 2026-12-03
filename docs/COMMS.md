# Messages, switching and observation: checklist and checkpoint

Scope: the owner and an authorized external advisor talk to the existing project sessions (orch, tl,
...) through Commander; sessions switch between the owner's Claude accounts as one recoverable
operation; Commander observes the running factory from the server. Commander does not schedule
product work: plusINTRANET's orchestrator, Team Lead, GLM lane and task IDs keep that role.

Baseline reviewed: aiCommander `50d4c1e` (also current main when this started). The lpm reference
(`2589dca`) was not consulted in this round (outside this session's repository access); nothing was
copied from it, so no license notice is needed.

## Checklist

| | Item | State |
|---|---|---|
| A | Stable logical agent id + versioned runtime binding (generation, native conversation, account ref, launch profile, state), mapped from existing records (`comms/identity.ts`) | done |
| A | Durable journal: persisted before delivery, idempotency keys, bounded by compaction, interrupted wakes recorded as uncertain at load (`comms/journal.ts`) | done |
| A | One dispatcher for owner, agents and advisors; authority from the authenticated sender; pause, project status, HOLD/FREEZE/STOP; per-receiver serialization (`comms/dispatcher.ts`) | done |
| A | No blind paste: a fixed wake line only into Claude Code's verified empty input box; Enter only after the box shows exactly that line (`comms/pane.ts`) | done |
| A | Receiver acknowledgment = the session's own `check_inbox`; correlated replies; requested actions tracked apart | done |
| A | Lifecycle hooks (HTTP) for sessions Commander starts: Stop-hook notice for busy sessions, permission/subagent/session events as reported data (`channel/hooks.ts`) | done for Commander-started sessions; not installed in orch/tl (see open items) |
| A | Official Channels (`--channels`) | evaluated, not used: stdio-only servers, custom channels need `--dangerously-load-development-channels` during the preview, Team/Enterprise owners must enable them |
| C | External MCP advisor tools over the shared services; writes gated by owner env, consent scope and a project allowlist | done |
| C | Real external round trip from ChatGPT | not done (see open items) |
| B | Manual switch of an idle session, persisted steps, preflight with native auth status, verified transfer, fenced cutover, verified restoration (`direct/switch.ts`) | done |
| B | Switch with interruption (`mode: "interrupt"`) and recovery (retry / rollback / abandon); restart during a switch → interrupted | done |
| B | Docker helper: new fixed lines, identical TS/Python builders, refusals tested | done (`docker-access.sh --refresh` needed on the host) |
| B | Commander-started (Direct) sessions: switch between Commander accounts | not done (they pick their account at start) |
| B | Automatic switching under an owner policy | not done (needs a verified quota/limit signal; see open items) |
| D | Server-side observer (independent of browsers), worker view, incidents with stable ids, evidence, responsible actor, bounded attempts, notify-once (`observe/`, see [MONITORING.md](MONITORING.md#observation-and-incidents)) | done |
| D | GET /live read-only; channel auto-connect moved to the observer and `POST …/channel/reconcile` | done |
| D | PR gate rule (current-head CI + required reviews + no gate action) | reported as not observable (branch protection/required reviews not read yet) |
| D | Product progress (requirements → tasks → PRs → acceptance) | not done |

## How a message travels

```
sender (owner UI / agent's send_to_agent / advisor's MCP send_to_agent)
  -> dispatcher.submit: authorize (sender principal, project, pause, HOLD/FREEZE/STOP), idempotency key
  -> journal "submitted" (fsync)            status: stored
  -> copy in the project's "Agent channel" log (the owner reads it there)
  -> per receiver, one step at a time:
       binding switching / not connected / HOLD      -> queued, with the reason
       screen = permission prompt, dialog, shell, ?  -> queued, nothing typed
       screen = working                              -> queued; the Stop hook tells it at turn end
       screen = Claude Code's empty input box        -> journal "wake" (intent), paste the fixed line,
                                                        check the box shows exactly it, Enter,
                                                        journal "wake_result"     status: woken
  -> the receiver calls check_inbox (its own token)  status: received   (bound to its generation)
  -> reply_to_message                                status: replied    (reply correlated, routed back)
  -> update_action                                   actionState: accepted … done (separate)
```

A wake whose result was not written (Commander stopped) is `uncertain`; before anything is typed again
the screen is read: an unsubmitted wake line still in the box is never typed over.

Owner API: `POST /api/comms/projects/:pid/messages` `{to, text, action?, idempotencyKey}`,
`GET …/messages`, `GET /api/comms/messages/:id`, `GET …/agents`, `PUT …/control` `{state: none|hold|freeze|stop, reason}`.

## Account switch

`requested → preflight → safe_point → old_stopped → transferred → launched → verified → committed`,
each step written before and after it runs (`settings/switch-operations.json`). See
[DIRECT.md](DIRECT.md#switching-orch-or-tl-to-another-claude-account) for the owner's view.
Fencing covers what goes through Commander (channel token, message delivery); it does not take GitHub
or file access away from a process, which is why the old process is confirmed gone before the new
one starts.

Workers: copied subagent transcripts are reported as `completed` only when the session was idle at
the safe point; after an interruption they are `unknown` (a copied transcript is not a live worker).
The GLM lane runs in its own service and is reported as `surviving`.

## Evidence

Simulated runtime (stand-ins for Claude Code, deterministic):
- `apps/server/test/comms.test.ts`: pane classifier on real captured Claude Code 2.1.334 screens; delivery, idempotency, permission prompt and shell refusals, crash → uncertain → reconciled, switching hold, HOLD/STOP/FREEZE, authority spoofing, compaction.
- `apps/server/test/switch.test.ts`: every switch step and failure (not signed in, inherited auth route, missing transcript, channel setup failure, busy session, concurrent switch, old process not stopping, crash mid-cutover → interrupted → retry, verification failure → rollback with the target's turns copied back).
- `apps/server/test/switch-tmux.test.ts`: the switch end to end through real tmux and the real fixed lines, with a Node stand-in for `claude`.
- `apps/server/test/channel.test.ts`: channel tools, inbox/reply round trip between two sessions, lifecycle hooks (Stop notice, no loop, permission reported).
- `apps/server/test/docker-helper.test.ts`: the root helper accepts the new lines exactly and refuses variants (shell appended, `;` in a flag value, unknown flag, scrub removed, `mv` for `cp`).
- `packages/mcp/test/mcp.test.ts`: advisor tools, scopes, annotations, write gating, caller from the token.
- `apps/server/test/observe.test.ts`: incident rules, notify-once, cooldowns, STOP/HOLD, unknown is never healthy, GET /live without side effects.

Real runtime (official Claude Code CLI 2.1.334 in tmux, in the build container; not the production `lane1` host):
- `scripts/canary-roundtrip.ts` → `docs/evidence/canary-roundtrip.json`: owner message → persisted → real session woken → its `check_inbox` → `reply_to_message` → correlated reply visible; same idempotency key returned the same message; an external client over OAuth (DCR + PKCE + owner consent) + MCP did the same and read the reply with `get_message_status` (marked `advice`); with a real permission prompt and with a shell in the pane, no paste and no Enter.
- `scripts/canary-switch.ts` → `docs/evidence/canary-switch.json`: a real turn before the switch; the switch **refused** because the target folder's sign-in came from the environment (`authMethod: oauth_token`), orch untouched; with that check relaxed for the canary only, the switch committed and the session, asked after the switch, answered the code word from its restored conversation (memory tools disabled, so it could only come from the conversation).
- Not shown with a real runtime: a change of Claude **account** (this container has one inherited sign-in), anything on the production host, anything from ChatGPT.

Findings from the real runs that shaped the code: the channel instructions make sessions call `read_memory`/`save_memory`, so a launch profile that does not allow the commander tools stops at a permission prompt; Claude Code shows `❯` followed by a no-break space in its input box; `claude auth status` reports `loggedIn: true` in an empty config folder when the environment supplies the sign-in.

## Independent review

The whole change was reviewed by a separate reviewer with no shared context (Codex is not available in
this environment, so this stood in for it). Its nine findings were fixed in one commit, each with a
regression test, and both real-CLI canaries were run again afterwards:
- with Commander's services present, the older `append_session_message` tool is gone (it bypassed the project allowlist and controls);
- the switch finds Claude Code in any pane and confirms the recorded pid exited; a running session without an identified process is refused;
- recovery options follow whether the stop began, not only the last completed step; one unfinished switch per agent;
- rollback copies back whenever the conversation was transferred;
- hidden-window results must name their own call;
- idempotent submit is one locked step; FREEZE holds queued requests; answers to the owner pass under STOP;
- unread messages expire and per-receiver queues are capped; compaction waits for growth;
- read endpoints no longer write identities.

## Open items and owner actions

1. **Docker helper refresh** (owner, root, once after deploying): `bash ~modarai/aicommander/src/deploy/account/docker-access.sh --refresh`. Without it the helper refuses the new switch lines and the new start line (the old switch is gone).
2. **Permissions of orch/tl for the commander tools**: allow `mcp__commander__check_inbox`, `reply_to_message`, `update_action`, `get_message_status`, `read_memory`, `save_memory`, `list_agents`, `read_channel`, `read_project_document` in their settings, or they stop at a permission prompt when woken (the observer reports it as a blocked prompt). A session started with `--agent X` can use only the tools on the `tools:` line of X's definition: that line must also list `mcp__commander__check_inbox` and `mcp__commander__reply_to_message` (or `mcp__commander`), or the session is connected and still cannot read its inbox. Commander reports this with the waiting message and as the `inbox-tools-hidden` incident; the definition belongs to the project, so Commander never edits it.
3. **External writes** stay off until the owner sets `AICOMMANDER_MCP_WRITE=1` and `AICOMMANDER_MCP_WRITE_PROJECTS=<plusINTRANET project id>`, and re-approves the connector with the write scope. Whether the ChatGPT workspace can call write tools is unverified (OpenAI docs were unreachable from the build environment).
4. **Lifecycle hooks in orch/tl**: not installed (they would need a per-session settings file inside the container, which the helper does not write). Their state stays screen-inferred.
5. **Automatic switching**: not built. It needs a verified exhaustion signal; today only Claude Code's own limit text on screen is recognised (observer rule `account-limit`), and a network error is never taken as one.
6. **Real account continuity on the host**: run `scripts/canary-switch.ts` logic against a canary session on the real host with two signed-in accounts, before switching orch.

## Owner notifications on a phone or desktop

ChatGPT cannot be woken by a server: it talks to Commander only during one of its own turns. So when an agent answers the owner or an advisor, or the observer raises an incident, Commander notifies the owner's devices (Web Push) and the owner opens ChatGPT and asks it to check (`list_my_messages`).

- Turned on per device on the project screen ("Notifications on this device"). On an iPhone, only from Commander added to the Home Screen.
- A push carries no payload. The device's worker (`/push-sw.js`) then reads `GET /api/push/summary` from Commander itself, signed in, and shows the latest event ("orch answered ChatGPT"). No message text is in a notification or passes through the push service.
- The VAPID key pair is made on first use and kept in the secret store. Needs `AICOMMANDER_SECRETS_DIR` and an https address (`AICOMMANDER_PUBLIC_BASE_URL`, or an https entry in `AICOMMANDER_ALLOWED_ORIGINS`).
- Only the push services of the major browsers are accepted as device addresses; a device the push service reports gone is removed. Pushes are coalesced to at most one per 20 seconds.


## Reliable delivery to busy agents (communication control plane)

### Assessment (what existed, what was added)

| Need | Before | Now |
|---|---|---|
| Durable, idempotent messages | journal + idempotency keys | unchanged; plus priority, refs, correlation id, per-message expiry, withdrawal |
| Delivery vs action states | separate | unchanged; four acknowledgments named explicitly (below) |
| Idle agent | guarded wake (typed line, verified box) | unchanged; wake line says how to load a deferred tool |
| Busy agent | waited for idle or a Stop hook (Commander-started sessions only) | **Commander's hooks for native sessions**: notice after any tool call, by priority; STOP enforced on tool calls |
| "Can it read its inbox?" | not visible | **communication health** per agent, from evidence |
| Held messages | silently absent from `check_inbox` | listed under `held` with the reason |

### Lifecycle and acknowledgments

Delivery status: `stored` → `queued` (waiting, with reason) → `woken` (told: a typed wake line or a hook notice) → `received` (the receiver's own runtime called `check_inbox`) → `replied`; closed: `failed`, `cancelled` (withdrawn before the read), `expired`. The requested action is tracked apart: `accepted`, `in_progress`, `blocked`, `done` (with evidence), `declined`.

`acks` on every message: **transport** (Commander stored it), **agent** (the receiver itself read it), **execution** (it accepted the action), **completion** (it reported done, with the evidence it gave). A notice in the receiver's context is never counted as its read.

### Priorities

| | Mid-turn notice (hooks) | Who may send |
|---|---|---|
| critical | at the next tool call | owner, Commander |
| high | at the next tool call, then at most every 30 s | anyone |
| normal | at most every 3 minutes | anyone |
| low | only at the turn's end | anyone |

The inbox is read highest priority first. STOP / FREEZE / HOLD are controls, not messages (below).

### Busy agents: why hooks, not a communication subagent

Measured on Claude Code 2.1.334: the `Agent` tool has no background mode, so a subagent can run only inside the parent's turn and cannot be triggered from outside while the parent works. Instead Commander itself is the deterministic communication worker (it stores, acknowledges transport, classifies, routes), and the runtime's own hooks carry the notice:

- `PostToolUse`: after any tool call of a busy session, Commander may add a short notice ("Commander inbox: 1 new message (1 urgent) from orch …") to its context. No text is typed; the turn is not interrupted; the message content is not in the notice.
- `PreToolUse`: while the owner's STOP is set, every tool call except the `mcp__commander__*` tools is refused, whatever the model decides.
- `Stop` / `SessionStart` / `UserPromptSubmit`: the turn-end and start notices, as before.

Evidence (real Claude Code 2.1.334 with a scripted stand-in model, Commander's own start line, hooks handler, dispatcher and journal): a high message submitted while the session was mid-turn reached the model's context right after its first tool call, in the same turn, with nothing typed (the test's terminal throws on any typing); the owner then set STOP and the next two tool calls did not run, the model saw the reason; the token reached the hook header from the environment and was on no command line. The read stays the agent's own `check_inbox`.

### Turning the hooks on for orch / tl (owner)

1. Deploy, then refresh the root helper (it accepts the new start and connect lines): `docker-access.sh --refresh` as root.
2. On the project screen, under the session: "Mid-turn messages and STOP: Turn on". It applies at the session's next start from Commander.
3. The hooks are **command hooks**: a fixed `curl` line posts each event to Commander and prints its answer. Claude Code runs command hooks outside its sandbox, so a project's sandbox does not affect them. Commander's earlier http hooks went through the sandbox's network proxy, which refused them with `HTTP 403`: first because the domain was not in `allowedDomains`, then, once it was, because the proxy refuses a name that resolves to the machine's own address (Commander on the same host). The container needs `curl`. A session started with the earlier http hooks can still be restarted from Commander, and is then on command hooks.
4. Restart it from Commander when it is idle. Commander rotates its channel token, writes it into the account folder's 0600 `commander-channel-<session>.token`, starts the session with its own `--mcp-config` (the `commander` server; `headersHelper` reads the bearer from that file) and `--settings` hooks (their `curl` reads the same file), and keeps its launch flags (`--agent …`). If the session is not connected to the Agent Channel, it is not restarted (never silently without hooks).

### Communication health

Per agent: `verified` only when its current runtime itself called the Agent Channel after it started (runtime start = process age from the snapshot, or its SessionStart hook); `broken` when its agent definition hides `check_inbox` / `reply_to_message`, or it was woken the maximum number of times since it started and never read; `unverified` otherwise; `not_connected` without membership. Shown under "To" in the Messages box, in the observer's agent rows, the agents API and MCP (`list_agents`, `get_agent_status`).

### Known limits

- A session started with `--agent X` reads X's definition from **its own working folder** (tl runs in `.claude/worktrees/tl-home`). Commander checks the definition as imported from the project, so a worktree that is behind can still hide the tools; the health then shows `broken` after the wakes, with the restart named.
- A notice puts the information in the session's context; whether it reads and acts is still the model's decision (its read is the acknowledgment). STOP is the control that does not depend on it.
- FREEZE and HOLD govern messages, not tool calls.
- Hooks and the health's runtime start need the refreshed helper; without it Commander falls back to the previous lines.
- While hooks fail (for example refused by a sandbox's network allowlist), Claude Code treats them as non-blocking: the session keeps working, but it gets no mid-turn notices and STOP is not enforced on it.
- Where the channel token is. Only in the session's 0600 token file (`$HOME/<account folder>/commander-channel-<session>.token`): not on a command line, not in the environment, not in `.claude.json` (Commander removes the shared setting). Claude Code's `headersHelper` and the hook's `curl` read it, outside the sandbox. A command the agent runs can read that file unless the project denies it: a project that runs its agents in the sandbox should list each session's token file in `sandbox.filesystem.denyRead` and `permissions.deny` `Read(...)`, through its own governance. Sessions started before this change keep their earlier setting (an environment hook token, a shared local setting) until their next start from Commander.
- A session started by hand (not from Commander) has no `commander` server: Commander no longer leaves a shared one in the folder, so it cannot borrow another session's identity. Start it from Commander to give it its own.
- ChatGPT cannot be woken by a server: the owner is notified instead (Web Push), and `list_my_messages` finds the answers.
