import { isClosed } from "./journal";
import type { MessageView } from "./dispatcher";
import type { AgentIdentity } from "./identity";
import { type ToolBlock, toolBlockText } from "./tool-access";

/*
 * Communication health of one agent, from evidence only. A terminal that exists is not "ready": an agent
 * is verified only when its current runtime itself called the Agent Channel (its own token) after that
 * runtime started. Kept apart from runtime health (does the process run) and execution health (does work
 * move), which the observer reports on their own.
 *
 *   verified       the current runtime called the channel since it started (it can read its inbox)
 *   unverified     connected, but no call from this runtime is known yet (or its start is not known)
 *   broken         known not to work: its agent definition hides the inbox tools, or it was woken the
 *                  maximum number of times since it started and never read
 *   not_connected  no Agent Channel membership: nothing can reach it
 */

export type CommState = "verified" | "unverified" | "broken" | "not_connected";

export interface CommHealth {
  state: CommState;
  reason: string;
  /** When the current runtime started (from its process), if known. */
  runtimeStartedAt: string | null;
  /** The runtime's last authenticated channel call, if any. */
  lastCallAt: string | null;
  /** Unread messages and the oldest one's age. */
  unread: number;
  oldestUnreadAt: string | null;
  /** Inbox tools its agent definition hides (with the fix), when that is the cause. */
  missingTools?: string[];
}

export interface CommInputs {
  agent: AgentIdentity;
  connected: boolean;
  lastCallAt: number | null;
  runtimeStartedAt: string | null;
  block: ToolBlock | null;
  /** Messages to this agent (any state). */
  messages: MessageView[];
  maxWakes: number;
}

export function commHealth(i: CommInputs): CommHealth {
  const unreadMsgs = i.messages.filter((m) => m.to.agentId === i.agent.agentId && !m.receivedAt && !isClosed(m)).sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  const base = {
    runtimeStartedAt: i.runtimeStartedAt,
    lastCallAt: i.lastCallAt ? new Date(i.lastCallAt).toISOString() : null,
    unread: unreadMsgs.length,
    oldestUnreadAt: unreadMsgs[0]?.submittedAt ?? null,
  };
  if (!i.connected) return { ...base, state: "not_connected", reason: `${i.agent.name} is not connected to the Agent Channel, so it cannot read messages` };
  if (i.block) return { ...base, state: "broken", reason: toolBlockText(i.agent.name, i.block), missingTools: i.block.missing.map((t) => `mcp__commander__${t}`) };

  const started = i.runtimeStartedAt ? Date.parse(i.runtimeStartedAt) : null;
  const calledSinceStart = i.lastCallAt !== null && started !== null && i.lastCallAt >= started;
  // Woken the maximum number of times in this runtime and never read: the inbox does not work for it.
  const stuck = unreadMsgs.filter((m) => m.wakes >= i.maxWakes && m.lastWake?.result === "submitted" && (started === null || Date.parse(m.lastWake.at) >= started));
  if (stuck.length && !calledSinceStart) {
    const since = i.runtimeStartedAt ? ` since this runtime started at ${i.runtimeStartedAt}` : "";
    return {
      ...base,
      state: "broken",
      reason: `${i.agent.name} was woken ${i.maxWakes} times and never read its inbox${since}. Likely causes: its agent definition changed after it started (restart it to load the commander tools), or the commander tools did not load in this session.`,
    };
  }
  if (calledSinceStart) return { ...base, state: "verified", reason: `this runtime called the Agent Channel at ${base.lastCallAt}` };
  if (started === null) return { ...base, state: "unverified", reason: i.lastCallAt ? `last channel call at ${base.lastCallAt}; when this runtime started is not known yet` : "connected, but this runtime has not called the Agent Channel yet (its start time is not known yet)" };
  return { ...base, state: "unverified", reason: `connected, but no channel call from this runtime since it started at ${i.runtimeStartedAt}${i.lastCallAt ? ` (last call ${base.lastCallAt}, from an earlier runtime)` : ""}` };
}
