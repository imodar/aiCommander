import type { IncomingMessage, ServerResponse } from "node:http";
import type { Dispatcher } from "../comms/dispatcher";
import type { AgentIdentity } from "../comms/identity";
import type { ChannelService, MemberView } from "./service";

/*
 * Claude Code lifecycle hooks, reported by the session itself over HTTP (Claude Code's `"type": "http"`
 * hooks, configured per session with --settings): session start/end, turn end (Stop), permission and
 * idle notifications, subagent start/stop. These are the runtime's own reports, so they replace screen
 * guessing where they exist; where they don't (sessions started outside Commander), observation stays
 * marked as inferred.
 *
 * The same endpoint lets a busy session learn about waiting messages without anything being typed: at
 * the end of a turn, a Stop hook answer `{"decision":"block","reason":...}` makes Claude Code continue
 * with that reason (once: stop_hook_active prevents a loop), and SessionStart / UserPromptSubmit get it
 * as additional context.
 *
 * Authentication is the session's Agent Channel token (same identity, same revocation).
 */

export const HOOKS_PATH = "/agent-channel/hooks";
const MAX_BODY = 64 * 1024;
const EVENTS = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "Notification", "SubagentStart", "SubagentStop", "PermissionRequest"] as const;

export interface LifecycleState {
  agentId: string;
  /** Claude Code's own session id, as the runtime reported it. */
  sessionId: string | null;
  lastEvent: string;
  lastEventAt: string;
  /** Set by a permission notification, cleared by the next turn activity. */
  waitingSince: string | null;
  waitingFor: string | null;
  turnEndedAt: string | null;
  promptAt: string | null;
  subagentsRunning: string[];
  subagentsDone: number;
  sessionEndedAt: string | null;
  /** When the runtime reported its start (SessionStart), if it did. */
  sessionStartedAt: string | null;
  /** Its last tool call (PostToolUse): the runtime is alive and working. */
  lastToolAt: string | null;
  source: "hook";
}

export class Lifecycle {
  private readonly states = new Map<string, LifecycleState>();

  get(agentId: string): LifecycleState | null {
    return this.states.get(agentId) ?? null;
  }

  record(agentId: string, ev: Record<string, unknown>, at = new Date().toISOString()): LifecycleState {
    const name = String(ev.hook_event_name ?? "");
    const s: LifecycleState = this.states.get(agentId) ?? { agentId, sessionId: null, lastEvent: name, lastEventAt: at, waitingSince: null, waitingFor: null, turnEndedAt: null, promptAt: null, subagentsRunning: [], subagentsDone: 0, sessionEndedAt: null, sessionStartedAt: null, lastToolAt: null, source: "hook" };
    s.lastEvent = name;
    s.lastEventAt = at;
    if (typeof ev.session_id === "string" && /^[0-9a-f-]{36}$/.test(ev.session_id)) s.sessionId = ev.session_id;
    const agent = typeof ev.agent_id === "string" ? ev.agent_id.slice(0, 80) : null;
    switch (name) {
      case "SessionStart":
        s.sessionStartedAt = at;
        s.sessionEndedAt = null;
        s.waitingSince = null;
        s.subagentsRunning = [];
        break;
      case "SessionEnd":
        s.sessionEndedAt = at;
        break;
      case "UserPromptSubmit":
        s.promptAt = at;
        s.waitingSince = null;
        s.waitingFor = null;
        break;
      case "Stop":
        s.turnEndedAt = at;
        s.waitingSince = null;
        s.waitingFor = null;
        break;
      case "Notification": {
        const kind = String(ev.notification_type ?? ev.matcher ?? "");
        const msg = typeof ev.message === "string" ? ev.message.slice(0, 200) : "";
        if (/permission/i.test(kind) || /permission/i.test(msg)) {
          s.waitingSince ??= at;
          s.waitingFor = `permission: ${msg || "a tool needs approval"}`;
        }
        break;
      }
      case "PermissionRequest":
        s.waitingSince ??= at;
        s.waitingFor = `permission: ${typeof ev.tool_name === "string" ? ev.tool_name.slice(0, 80) : "a tool"}`;
        break;
      case "PostToolUse":
        s.lastToolAt = at;
        s.waitingSince = null;
        s.waitingFor = null;
        break;
      case "SubagentStart":
        if (agent && !s.subagentsRunning.includes(agent)) s.subagentsRunning = [...s.subagentsRunning, agent].slice(-50);
        break;
      case "SubagentStop":
        if (agent) s.subagentsRunning = s.subagentsRunning.filter((x) => x !== agent);
        s.subagentsDone++;
        break;
    }
    this.states.set(agentId, s);
    return s;
  }
}

/** The per-session --settings that report these events to Commander (written 0600; a hook token, see hookToken). */
export function hooksSettings(url: string, token: string): Record<string, unknown> {
  const hook = { type: "http", url, headers: { Authorization: `Bearer ${token}` }, timeout: 10 };
  return { hooks: Object.fromEntries(EVENTS.map((e) => [e, [{ hooks: [hook] }]])) };
}

export function hooksHandler(deps: { channel: ChannelService; identity: (m: MemberView) => Promise<AgentIdentity>; dispatcher: Dispatcher; lifecycle: Lifecycle; notify?: (projectId: string) => void; control?: (projectId: string) => "none" | "hold" | "freeze" | "stop"; controlReason?: (projectId: string) => string | undefined }) {
  /** When each runtime was last told mid-turn that messages wait (rate per priority, in the dispatcher). */
  const lastNotice = new Map<string, number>();
  const send = (res: ServerResponse, status: number, body?: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(body === undefined ? "" : JSON.stringify(body));
  };
  return (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      const m = /^Bearer ([\x21-\x7e]{1,200})$/.exec(req.headers.authorization ?? "");
      // The hook token (or the channel token of a session not yet reconnected). A hook call is not an inbox read:
      // it does not count as the runtime's channel call.
      const me = m ? deps.channel.authenticateHook(m[1]!) : null;
      if (!me) return send(res, 401, { error: "invalid or missing channel token" });
      if (req.method !== "POST") return send(res, 405, { error: "POST only" });
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX_BODY) return send(res, 413, { error: "too large" });
        chunks.push(c as Buffer);
      }
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        return send(res, 400, { error: "invalid JSON" });
      }
      const agent = await deps.identity(me);
      deps.lifecycle.record(agent.agentId, ev);
      deps.notify?.(agent.projectId);
      const name = String(ev.hook_event_name ?? "");
      const tool = typeof ev.tool_name === "string" ? ev.tool_name : "";
      if (name === "PreToolUse") {
        // The owner's STOP is enforced on the runtime itself: no tool runs, whatever the model decides. Its
        // inbox stays open, so it can still read why and answer.
        if (deps.control?.(agent.projectId) === "stop" && !tool.startsWith("mcp__commander__")) {
          const why = deps.controlReason?.(agent.projectId);
          return send(res, 200, { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Commander: the owner set STOP on this project${why ? ` (${why.slice(0, 200)})` : ""}. No tool runs until the owner lifts it. You can still read and answer your Commander inbox.` } });
        }
        return send(res, 200);
      }
      if (name === "PostToolUse") {
        if (tool.startsWith("mcp__commander__")) return send(res, 200);
        const last = lastNotice.get(agent.agentId);
        const text = await deps.dispatcher.midTurnNotice(agent, last === undefined ? null : Date.now() - last);
        if (!text) return send(res, 200);
        lastNotice.set(agent.agentId, Date.now());
        return send(res, 200, { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text } });
      }
      if (name === "Stop" && ev.stop_hook_active !== true) {
        const notice = await deps.dispatcher.turnEndNotice(agent, "stop");
        if (notice) return send(res, 200, { decision: "block", reason: notice });
        return send(res, 200);
      }
      if (name === "SessionStart" || name === "UserPromptSubmit") {
        const notice = await deps.dispatcher.turnEndNotice(agent, name === "SessionStart" ? "session_start" : "prompt");
        if (notice) return send(res, 200, { hookSpecificOutput: { hookEventName: name, additionalContext: notice } });
      }
      return send(res, 200);
    })().catch(() => {
      if (!res.headersSent) send(res, 500, { error: "internal" });
    });
  };
}
