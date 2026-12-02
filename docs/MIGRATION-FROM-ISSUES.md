# Moving operational communication from a GitHub issue to aiCommander

Today the orchestrator and the Team Lead of PlusINTRANET coordinate on GitHub issue #495 (which continues #93). This guide moves the *operational* traffic (instructions, requests, acknowledgments, progress, escalations) to aiCommander and leaves GitHub with what it is good at: issues, pull requests, specifications, ADRs, reviews, evidence and permanent decisions.

Nothing here is applied by Commander. The agent definitions and skills belong to the project and change through its own governance pull requests, with the owner's approval.

## Why

| | GitHub issue | aiCommander |
|---|---|---|
| Delivery | the receiver sees it on its next poll | woken when idle; told after any tool call when busy (hooks) |
| Proof it was read | none | `agent` acknowledgment: the receiver's own `check_inbox` |
| Requested action | free text | `accepted` → `in_progress` → `done` with evidence, or `blocked` / `declined` with why |
| Priority, expiry, withdrawal | no | yes |
| Stuck message | someone notices | watchdog: urgent unread, stalled action, broken inbox, with the owner notified |
| Owner controls | none | HOLD / FREEZE / STOP; STOP enforced on tool calls with hooks on |

## What replaces each line on #495

| On #495 today | In aiCommander |
|---|---|
| The Team Lead's status line every 30 minutes | `post_note` (the project's shared log); optional digest to #495 by the audit mirror |
| `TL-ESCALATE: <id> …` | `send_to_agent` to `orch`, `priority: high`, `action` when it asks for a decision, `refs: [<task id>]` |
| `TAKEOVER <task>` (orchestrator takes a lane task) | `send_to_agent` to `tl`, `action: "TAKEOVER <task>"`, `priority: high`; tl answers with `update_action` `accepted`, then `done` when it stopped sending for it |
| `HANDBACK <task>` | `send_to_agent` to `tl`, `action: "HANDBACK <task>"`; tl reports `accepted` / `done` |
| "Resume GLM dispatch" and other instructions | `send_to_agent` with `action`, `refs` (task ids); tl reports `done` with evidence (the request ids sent, the rounds started) |
| The owner's orders | the owner's own message in Commander (authority `owner-instruction`) |
| An advisor's (ChatGPT's) analysis | `send_to_agent` as advice; on the owner's behalf only under a delegation the owner made |

## Transition: one authoritative channel at a time

1. **Parallel (now).** #495 stays authoritative. Agents also send the same instruction through Commander, so its delivery can be measured. Prerequisites:
   - both agent definitions list `mcp__commander__check_inbox`, `reply_to_message`, `update_action`, `get_message_status`, `send_to_agent`, `list_agents` (done for orch and tl);
   - Commander's hooks are on for `orch` and `tl` and both were restarted from Commander;
   - both show **reads its inbox** (communication health `verified`) on Live Operations.
2. **Commander authoritative.** After a week with every urgent message read within its target and no `communication-broken` or `action-stalled` incident left open, the owner merges the definition and skill changes below. From then on an operational instruction exists only in Commander; #495 receives the audit digest (Commander → Messages → audit mirror, issue 495) and the Team Lead's daily summary.
3. **GitHub for engineering only.** #495 is closed for operational traffic; it keeps decisions that governance requires on GitHub.

Rollback at any step: revert the definition change; Commander keeps working, the agents go back to the issue.

## Text for the project's governance pull request (proposed, not applied)

In `.claude/agents/team-lead.md`, "Your line on #495":

> Post your status line as a note in Commander (`post_note`) every 30 minutes and at once on a hand-off, a P0 or P1, a refusal or failure that repeats, or an idle lane. Escalate with `send_to_agent` to `orch`, priority `high`, `refs` the task id, `action` the decision you need. Answer every Commander message with `reply_to_message`; report every requested action with `update_action`, and `done` only with evidence (request ids sent, rounds started, PR numbers).

In `.claude/agents/orchestrator.md`, wherever it says to watch #495 or write `TAKEOVER` / `HANDBACK` there:

> Watch the Team Lead's notes and escalations in Commander (`check_inbox`, `read_channel`). A `TAKEOVER` or `HANDBACK` is a Commander request to `tl` with that action and the task id; it is in effect when tl reports `accepted`.

In the `work-loop` skill, section 7: replace "#495" as the place for status, escalation, takeover and handback with the Commander tools above, and keep #495 as the audit record that receives Commander's digest.

## Recovery procedures (owner)

| Live Operations shows | Do |
|---|---|
| **cannot read**: its definition hides the tools | add the `mcp__commander__…` tools to that agent's `tools:` line in the folder the session runs in (a worktree included), then Restart it from Commander |
| **cannot read**: woken N times and never read since it started | Restart it from Commander (its launch flags are kept); if it persists, check its `tools:` line in its own working folder |
| **not confirmed** after a restart | send it a short message; it becomes `verified` at its first `check_inbox` |
| messages waiting with "held: the project is under FREEZE / HOLD / STOP" | lift the control, or leave them held: they arrive when it is lifted |
| `urgent-unread` | the agent is busy or cannot read: with hooks on it is told after its next tool call; without hooks, turn them on and restart it when idle |
| `action-stalled` | Commander already asked the agent to report; read its answer, or withdraw / resend the request |
| GLM idle with work | the capacity card says why (paused, heartbeat lost, daily cap, nothing sent); a lane request comes from the Team Lead |

An advisor connection can file `request_recovery` (restart a session, turn hooks on); it appears in the Approval Center and nothing runs until the owner does it.
