import { createHash } from "node:crypto";
import type { FileStore } from "@aicommander/filestore";
import { z } from "zod";
import type { MessageView, ProjectControl } from "../comms/dispatcher";
import type { PaneClass } from "../comms/pane";
import { type ToolBlock, toolBlockText } from "../comms/tool-access";
import type { CommHealth } from "../comms/health";
import { isClosed } from "../comms/journal";
import type { LaneView } from "../direct/glm-lane";

/*
 * Operational incidents: deterministic rules over what the observer saw (no model call). An incident
 * names one bottleneck in the agent factory (a message nobody reads, a session stuck on a prompt, a
 * dead runtime with work in its inbox, ...), with the evidence it rests on, who can resolve it and the
 * only follow-up Commander may take:
 *   none                     - shown, nothing else
 *   notify_responsible_agent - one message from Commander through the shared dispatcher (bounded
 *                              attempts, cooldown, stable idempotency key per incident and attempt)
 *   owner_decision           - the owner is told once per unchanged state; Commander does nothing
 * Commander never schedules product work: plusINTRANET's orchestrator, Team Lead and GLM lane own
 * dispatch. A rule whose inputs are not observable says so in `coverage` instead of guessing, and an
 * incident is resolved only on positive evidence that the condition is gone (unknown is never healthy).
 */

export type RuleId =
  | "message-queued"
  | "blocked-prompt"
  | "runtime-down"
  | "glm-idle-with-work"
  | "result-waiting"
  | "pr-gate-waiting"
  | "lost-heartbeat"
  | "host-pressure"
  | "account-limit"
  | "inbox-tools-hidden"
  | "urgent-unread"
  | "action-stalled"
  | "communication-broken";

export const RULES: RuleId[] = ["message-queued", "blocked-prompt", "runtime-down", "glm-idle-with-work", "result-waiting", "pr-gate-waiting", "lost-heartbeat", "host-pressure", "account-limit", "inbox-tools-hidden", "urgent-unread", "action-stalled", "communication-broken"];

const ConfidenceZ = z.enum(["verified", "reported", "inferred"]);
export const Evidence = z.strictObject({ source: z.string().max(200), observedAt: z.string().max(40), value: z.string().max(600), confidence: ConfidenceZ });
export type Evidence = z.infer<typeof Evidence>;
export type NextAction = "none" | "notify_responsible_agent" | "owner_decision";

/** What one rule found for one subject on this pass. */
export interface Finding {
  rule: RuleId;
  /** Stable within the rule: "agent:<id>", "lane:glm-coder", "host:<server>:disk", "message:<id>". */
  subject: string;
  scope: "agent" | "message" | "lane" | "host" | "project";
  title: string;
  impact: string;
  /** "owner", an agent's name in the project (tl, orch, ...), or "none". */
  responsibleActor: string;
  allowedNextAction: NextAction;
  evidence: Evidence[];
  /** Only what defines "the same incident state": a change re-notifies the owner. No timestamps. */
  state: string;
  /** Text of the notice to the responsible agent (notify_responsible_agent only). */
  notice?: string;
  /** The agent this is about (the one that must run or read), so the owner sees one cause per agent. */
  agent?: AgentRef;
}

/** An agent named in an incident: its name, and "<source>/<session>" when its session is known. */
export interface AgentRef {
  name: string;
  key: string | null;
}

const refOf = (input: ProjectInput, name: string): AgentRef => ({ name, key: input.agents?.find((a) => a.name === name)?.key ?? null });

/** A wait as people say it: 45 s, 12 min, 5 h, 3 d. */
export function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  if (s < 90 * 60) return `${Math.round(s / 60)} min`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}

export interface RuleResult {
  rule: RuleId;
  findings: Finding[];
  /** Subjects checked and found clear on this pass, with what was observed (resolution evidence). */
  clear: Array<{ subject: string; evidence: Evidence[] }>;
  /** Set when the rule could not be evaluated, or only partly: "not observable: <why>" / "partial: <why>". */
  coverage?: string;
}

// ---- observations the rules read (built by observer.ts, kept in memory only) ----

export interface AgentObs {
  /** "<source>/<session>". */
  key: string;
  agentId: string | null;
  name: string;
  binding: "active" | "switching" | "stopped" | "unknown" | null;
  /** running: listed; stopped: listed as not running; missing: its source was read and it is not there; unreadable: its source could not be read. */
  presence: "running" | "stopped" | "missing" | "unreadable";
  pane: PaneClass;
  paneReason: string;
  paneSource: string;
  paneConfidence: "verified" | "inferred";
  /** When the current pane class was first seen (continuously since), and last seen. */
  paneSince: string | null;
  paneAt: string | null;
  /** Last lines of its screen (memory only, for the account-limit rule). */
  lines: string[] | null;
  /** Messages not read yet by its runtime, and requests whose action is not done or declined. */
  unread: number;
  openRequests: number;
  /** Its agent definition hides the commander inbox tools (null: they are allowed; absent: not read). */
  inboxBlock?: ToolBlock | null;
  /** Can it read its inbox (from evidence); absent when not known. */
  communication?: CommHealth | null;
}

export interface ProjectInput {
  projectId: string;
  now: number;
  /** null: the project's sessions could not be listed on this pass. */
  agents: AgentObs[] | null;
  agentsError?: string | undefined;
  messages: MessageView[];
  /** null: no GLM lane serves this project (or it could not be read). */
  lane: LaneView | null;
  /** Last activity of the Team Lead session ("tl"), when observed; null = unknown. */
  tlActivityAt: string | null;
  /** null: no GitHub client for the project. */
  github: { observedAt: string; pulls: number } | null;
  /** The thresholds for messages to one agent (the owner's per-agent values); absent: the project's. */
  agentThresholds?: (name: string) => Thresholds;
}

export interface HostServerObs {
  id: string;
  displayName: string;
  observedAt: string;
  freshness: "live" | "fresh" | "stale" | "unknown";
  disk: Array<{ mountPoint: string; usedPercent: number | null }>;
  memoryUsedPercent: number | null;
  load1: number | null;
  cores: number | null;
}

export interface Thresholds {
  queueMs: number;
  maxWakes: number;
  /** A critical or high message unread longer than this is escalated to the owner. */
  urgentAckMs: number;
  /** A requested action accepted but not started (or in progress without an update) longer than this. */
  progressMs: number;
  promptMs: number;
  downMs: number;
  heartbeatMs: number;
  glmIdleMs: number;
  resultMs: number;
  diskPercent: number;
  memPercent: number;
  loadPerCore: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  queueMs: 15 * 60_000,
  maxWakes: 3,
  urgentAckMs: 60_000,
  progressMs: 30 * 60_000,
  promptMs: 10 * 60_000,
  downMs: 2 * 60_000,
  heartbeatMs: 10 * 60_000,
  glmIdleMs: 20 * 60_000,
  resultMs: 30 * 60_000,
  diskPercent: 90,
  memPercent: 90,
  loadPerCore: 2,
};

/** Thresholds from the environment (minutes and percents); a value that is not a positive number keeps the default. */
export function thresholdsFromEnv(env: NodeJS.ProcessEnv = process.env): Thresholds {
  const num = (name: string, def: number, scale = 1) => {
    const v = Number(env[name]);
    return Number.isFinite(v) && v > 0 ? v * scale : def;
  };
  const d = DEFAULT_THRESHOLDS;
  return {
    queueMs: num("AICOMMANDER_OBSERVE_QUEUE_MINUTES", d.queueMs, 60_000),
    maxWakes: num("AICOMMANDER_OBSERVE_MAX_WAKES", d.maxWakes),
    urgentAckMs: num("AICOMMANDER_OBSERVE_URGENT_ACK_SECONDS", d.urgentAckMs, 1000),
    progressMs: num("AICOMMANDER_OBSERVE_PROGRESS_MINUTES", d.progressMs, 60_000),
    promptMs: num("AICOMMANDER_OBSERVE_PROMPT_MINUTES", d.promptMs, 60_000),
    downMs: num("AICOMMANDER_OBSERVE_DOWN_MINUTES", d.downMs, 60_000),
    heartbeatMs: num("AICOMMANDER_OBSERVE_HEARTBEAT_MINUTES", d.heartbeatMs, 60_000),
    glmIdleMs: num("AICOMMANDER_OBSERVE_GLM_IDLE_MINUTES", d.glmIdleMs, 60_000),
    resultMs: num("AICOMMANDER_OBSERVE_RESULT_MINUTES", d.resultMs, 60_000),
    diskPercent: num("AICOMMANDER_OBSERVE_DISK_PERCENT", d.diskPercent),
    memPercent: num("AICOMMANDER_OBSERVE_MEM_PERCENT", d.memPercent),
    loadPerCore: num("AICOMMANDER_OBSERVE_LOAD_PER_CORE", d.loadPerCore),
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
const age = (now: number, at: string | null | undefined) => (at ? now - Date.parse(at) : null);
const mins = (ms: number) => `${Math.round(ms / 60_000)} min`;
const SOURCE_ERROR = "not observable: the project's sessions could not be listed on this pass";

/** Held by the owner's own choice (HOLD, STOP, pause): not a bottleneck to report. */
const OWNER_HELD = /under (HOLD|STOP|FREEZE)|AI actions are paused|project is paused/i;
const UNREAD: Array<MessageView["status"]> = ["stored", "queued", "woken", "uncertain"];

/** Messages to an agent that its runtime has not read for too long, or that were woken N times without a read. */
export function ruleMessageQueued(input: ProjectInput, t0: Thresholds): RuleResult {
  const out: RuleResult = { rule: "message-queued", findings: [], clear: [] };
  const byAgent = new Map<string, { name: string; msgs: MessageView[] }>();
  for (const m of input.messages) {
    if (m.to.agentId.startsWith("principal:")) continue;
    const g = byAgent.get(m.to.agentId) ?? { name: m.to.name, msgs: [] };
    g.msgs.push(m);
    byAgent.set(m.to.agentId, g);
  }
  const at = iso(input.now);
  for (const [agentId, g] of byAgent) {
    const subject = `agent:${agentId}`;
    const t = input.agentThresholds?.(g.name) ?? t0;
    const stuck = g.msgs
      .filter((m) => UNREAD.includes(m.status) && !OWNER_HELD.test(m.waitReason ?? ""))
      .filter((m) => (age(input.now, m.submittedAt) ?? 0) > t.queueMs || m.wakes >= t.maxWakes)
      .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
    if (!stuck.length) {
      out.clear.push({ subject, evidence: [{ source: "comms journal", observedAt: at, value: `no message to ${g.name} unread past ${mins(t.queueMs)} or ${t.maxWakes} wakes`, confidence: "verified" }] });
      continue;
    }
    const oldest = stuck[0]!;
    const reason = oldest.waitReason ?? "no delivery step recorded yet";
    // A receiver that is only busy is told at the end of its turn; everything else needs the owner.
    const busy = /receiver is working/i.test(reason);
    out.findings.push({
      rule: "message-queued",
      subject,
      scope: "agent",
      title: `${stuck.length} message${stuck.length === 1 ? "" : "s"} to ${g.name} not read`,
      impact: `${g.name} has not read ${stuck.length === 1 ? "a message" : `${stuck.length} messages`} (the oldest for ${dur(age(input.now, oldest.submittedAt) ?? 0)}); senders wait on it.`,
      responsibleActor: busy ? g.name : "owner",
      allowedNextAction: busy ? "none" : "owner_decision",
      evidence: [
        { source: "comms journal", observedAt: at, value: `oldest ${oldest.id} submitted ${oldest.submittedAt}, status ${oldest.status}, ${oldest.wakes} wake(s)`, confidence: "verified" },
        { source: "dispatcher", observedAt: at, value: `waiting because: ${reason}`.slice(0, 600), confidence: "verified" },
      ],
      state: `${oldest.id}|${busy ? "busy" : "blocked"}`,
      agent: refOf(input, g.name),
    });
  }
  return out;
}

/** A Claude Code session waiting on a permission prompt or a dialog for too long: only the owner answers those. */
export function ruleBlockedPrompt(input: ProjectInput, t: Thresholds): RuleResult {
  const out: RuleResult = { rule: "blocked-prompt", findings: [], clear: [] };
  if (!input.agents) return { ...out, coverage: SOURCE_ERROR };
  for (const a of input.agents) {
    const subject = `agent:${a.key}`;
    if (a.pane === "unknown") continue; // not evaluated: neither blocked nor clear
    const since = age(input.now, a.paneSince);
    if ((a.pane === "claude-permission" || a.pane === "claude-dialog") && since !== null && since > t.promptMs) {
      out.findings.push({
        rule: "blocked-prompt",
        subject,
        scope: "agent",
        title: `${a.name} waits on ${a.pane === "claude-permission" ? "a permission prompt" : "a question or dialog"}`,
        impact: `${a.name} has been stopped at its own prompt for ${mins(since)}; nothing it was doing continues until someone answers it.`,
        responsibleActor: "owner",
        allowedNextAction: "owner_decision",
        evidence: [{ source: a.paneSource, observedAt: a.paneAt ?? iso(input.now), value: `${a.paneReason} (since ${a.paneSince})`, confidence: a.paneConfidence }],
        state: a.pane,
        agent: { name: a.name, key: a.key },
      });
    } else out.clear.push({ subject, evidence: [{ source: a.paneSource, observedAt: a.paneAt ?? iso(input.now), value: `screen shows: ${a.paneReason}`, confidence: a.paneConfidence }] });
  }
  return out;
}

/** Dropped to a shell, or its session is gone, while messages or requested actions wait for it. Restarting is the owner's call. */
export function ruleRuntimeDown(input: ProjectInput, t: Thresholds): RuleResult {
  const out: RuleResult = { rule: "runtime-down", findings: [], clear: [] };
  if (!input.agents) return { ...out, coverage: SOURCE_ERROR };
  for (const a of input.agents) {
    const subject = `agent:${a.key}`;
    if (a.presence === "unreadable" || a.pane === "unknown") continue; // the lost-heartbeat rule covers unreadable
    const down = a.pane === "shell" || a.pane === "dead";
    const since = age(input.now, a.paneSince);
    const work = a.unread + a.openRequests;
    if (down && work > 0 && since !== null && since > t.downMs) {
      out.findings.push({
        rule: "runtime-down",
        subject,
        scope: "agent",
        title: `${a.name} is not running Claude Code${a.pane === "shell" ? " (a shell)" : ""} with work waiting`,
        impact: `${a.unread} unread message(s) and ${a.openRequests} open request(s) for ${a.name} cannot be handled until it runs again.`,
        responsibleActor: "owner",
        allowedNextAction: "owner_decision",
        evidence: [
          { source: a.paneSource, observedAt: a.paneAt ?? iso(input.now), value: `${a.paneReason} (since ${a.paneSince})`, confidence: a.paneConfidence },
          { source: "comms journal", observedAt: iso(input.now), value: `${a.unread} unread, ${a.openRequests} open request(s)`, confidence: "verified" },
        ],
        state: a.pane,
        agent: { name: a.name, key: a.key },
      });
    } else out.clear.push({ subject, evidence: [{ source: a.paneSource, observedAt: a.paneAt ?? iso(input.now), value: down ? `${a.paneReason}; no unread message or open request` : `screen shows: ${a.paneReason}`, confidence: a.paneConfidence }] });
  }
  return out;
}

/**
 * The GLM lane is alive and not paused, requests wait in its folder, and no round is at work. Only the
 * lane's own files are read; the Team Lead is told, Commander never starts a round itself. Whether the
 * backlog holds eligible work that was never written as a request is not observable.
 */
export function ruleGlmIdle(input: ProjectInput, t: Thresholds): RuleResult {
  const out: RuleResult = { rule: "glm-idle-with-work", findings: [], clear: [] };
  const lane = input.lane;
  if (!lane) return { ...out, coverage: "not observable: no GLM coder lane serves this project's repository on this machine" };
  const partial = "partial: only requests already written to .doc/requests/code are seen; whether the backlog has eligible work (or its prerequisites are ready) lives in the orchestrator's plan, which Commander does not read";
  const subject = "lane:glm-coder";
  const ev = (value: string): Evidence => ({ source: `glm lane files (${lane.evidence.rounds})`.slice(0, 200), observedAt: lane.observedAt, value, confidence: "inferred" });
  if (lane.alive !== true) return { ...out, coverage: `${partial}; its heartbeat is ${lane.alive === false ? "lost" : "unknown"}, so idleness is not judged` };
  const queued = lane.rounds.filter((r) => r.state === "queued").sort((a, b) => (a.requestedAt ?? "").localeCompare(b.requestedAt ?? ""));
  const working = lane.rounds.filter((r) => r.state === "working");
  const capped = lane.dailyCap !== null && lane.startedToday >= lane.dailyCap;
  const oldest = queued[0];
  const waited = age(input.now, oldest?.requestedAt);
  if (lane.paused || capped || working.length || !oldest || waited === null || waited <= t.glmIdleMs) {
    const why = lane.paused ? `paused: ${lane.paused}` : capped ? `daily cap reached (${lane.startedToday}/${lane.dailyCap})` : working.length ? `${working.length} round(s) at work` : !oldest ? "no request waiting" : `oldest request waits ${waited === null ? "an unknown time" : mins(waited)}`;
    out.clear.push({ subject, evidence: [ev(why)] });
    return { ...out, coverage: partial };
  }
  out.findings.push({
    rule: "glm-idle-with-work",
    subject,
    scope: "lane",
    title: `GLM lane idle with ${queued.length} request(s) waiting`,
    impact: `No GLM round has been at work while ${queued.length} request(s) wait, the oldest (${oldest.id}) for ${mins(waited)}.`,
    responsibleActor: "tl",
    allowedNextAction: "notify_responsible_agent",
    evidence: [
      ev(`${queued.length} queued (oldest ${oldest.id} requested ${oldest.requestedAt}), 0 working, not paused${lane.dailyCap !== null ? `, ${lane.startedToday}/${lane.dailyCap} started today` : ""}`),
      { source: lane.evidence.heartbeat.slice(0, 200), observedAt: lane.observedAt, value: `lane heartbeat ${lane.heartbeatAt}`, confidence: "inferred" },
    ],
    state: oldest.id,
    notice: `Commander observer: the GLM coder lane looks idle while ${queued.length} request(s) wait in .doc/requests/code (oldest: ${oldest.id}, requested ${oldest.requestedAt}); its service heartbeat is recent and it is not paused. Commander does not start GLM work: please check whether the lane should pick these up, or whether the requests are not ready.`,
  });
  return { ...out, coverage: partial };
}

/**
 * A finished result nobody has processed: GLM outcome files newer than the Team Lead's last observed
 * activity, and requests whose receiver replied but never reported on the requested action.
 */
export function ruleResultWaiting(input: ProjectInput, t: Thresholds): RuleResult {
  const out: RuleResult = { rule: "result-waiting", findings: [], clear: [] };
  const at = iso(input.now);
  const notes: string[] = [];
  const lane = input.lane;
  if (lane) {
    const subject = "lane:glm-outcomes";
    const answered = lane.rounds.filter((r) => r.state === "answered" && r.outcomeAt).sort((a, b) => b.outcomeAt!.localeCompare(a.outcomeAt!));
    if (input.tlActivityAt === null) notes.push("GLM outcomes: the Team Lead's (tl) last activity is not observed, so outcomes are not judged as waiting");
    else {
      const waiting = answered.filter((r) => r.outcomeAt! > input.tlActivityAt! && (age(input.now, r.outcomeAt) ?? 0) > t.resultMs);
      if (waiting.length) {
        out.findings.push({
          rule: "result-waiting",
          subject,
          scope: "lane",
          title: `${waiting.length} GLM outcome(s) newer than tl's last activity`,
          impact: `GLM round result(s) ${waiting.map((r) => r.id).join(", ").slice(0, 200)} were written after the Team Lead was last seen active; their work is not taken further until someone reads them.`,
          responsibleActor: "tl",
          allowedNextAction: "notify_responsible_agent",
          evidence: [
            { source: "glm lane .outcome files (mtime)", observedAt: lane.observedAt, value: waiting.map((r) => `${r.id} at ${r.outcomeAt}`).join("; ").slice(0, 600), confidence: "inferred" },
            { source: "observer: tl session screen and journal", observedAt: at, value: `tl last active ${input.tlActivityAt}`, confidence: "inferred" },
          ],
          state: waiting[0]!.id,
          notice: `Commander observer: GLM round outcome(s) ${waiting.map((r) => r.id).join(", ").slice(0, 300)} were written after your last observed activity and may not have been processed yet (.doc/requests/code/<id>.outcome).`,
        });
      } else out.clear.push({ subject, evidence: [{ source: "glm lane .outcome files (mtime)", observedAt: lane.observedAt, value: `no outcome newer than tl's last activity (${input.tlActivityAt}) for over ${mins(t.resultMs)}`, confidence: "inferred" }] });
    }
  } else notes.push("GLM outcomes: no GLM lane serves this project");
  for (const m of input.messages) {
    if (m.kind !== "request") continue;
    const subject = `message:${m.id}`;
    const repliedAge = age(input.now, m.repliedAt);
    if (m.status === "replied" && !m.actionState && repliedAge !== null && repliedAge > t.resultMs && !m.to.agentId.startsWith("principal:")) {
      out.findings.push({
        rule: "result-waiting",
        subject,
        scope: "message",
        title: `${m.to.name} replied to a request but never reported on the action`,
        impact: `${m.from.name} asked ${m.to.name} to act ("${(m.action ?? "").slice(0, 120)}"); a reply came at ${m.repliedAt}, but whether the action was accepted is unknown.`,
        responsibleActor: m.to.name,
        allowedNextAction: "notify_responsible_agent",
        evidence: [{ source: "comms journal", observedAt: at, value: `${m.id}: replied ${m.repliedAt}, no action state reported`, confidence: "verified" }],
        state: "replied-no-action",
        notice: `Commander observer: you replied to request ${m.id} from ${m.from.name} but did not report on the requested action. If you accepted, declined or finished it, record that with update_action (commander MCP server).`,
      });
    } else if (m.status === "replied" || m.actionState) out.clear.push({ subject, evidence: [{ source: "comms journal", observedAt: at, value: m.actionState ? `action ${m.actionState}` : `replied ${m.repliedAt}, within ${mins(t.resultMs)}`, confidence: "verified" }] });
  }
  return notes.length ? { ...out, coverage: `partial: ${notes.join("; ")}` } : out;
}

/**
 * A PR whose current head is green and whose required reviews are satisfied but that waits on its gate.
 * Merge eligibility is never inferred from green CI alone: branch protection, required checks and
 * review state must be read, and Commander's GitHub client reads none of them yet.
 */
export function rulePrGate(input: ProjectInput): RuleResult {
  const why = input.github
    ? "not observable: Commander reads open PRs and their check runs, but not branch protection, required checks or review state, so a PR is never judged ready for its gate"
    : "not observable: no GitHub client for this project (Accounts or the project's GitHub binding)";
  return { rule: "pr-gate-waiting", findings: [], clear: [], coverage: why };
}

/** An active runtime whose screen cannot be read for too long while requested actions are open. */
export function ruleLostHeartbeat(input: ProjectInput, t: Thresholds): RuleResult {
  const out: RuleResult = { rule: "lost-heartbeat", findings: [], clear: [] };
  const at = iso(input.now);
  if (input.agents) {
    for (const a of input.agents) {
      const subject = `agent:${a.key}`;
      const unreadable = a.presence === "unreadable" || a.pane === "unknown";
      const since = age(input.now, a.paneSince);
      if (unreadable && a.binding === "active" && a.openRequests > 0 && since !== null && since > t.heartbeatMs) {
        out.findings.push({
          rule: "lost-heartbeat",
          subject,
          scope: "agent",
          title: `${a.name}: no readable heartbeat with open requests`,
          impact: `${a.name} is bound as active but its screen has not been readable for ${mins(since)}; ${a.openRequests} requested action(s) may be stalled.`,
          responsibleActor: "owner",
          allowedNextAction: "owner_decision",
          evidence: [
            { source: a.paneSource, observedAt: a.paneAt ?? at, value: `${a.paneReason} (since ${a.paneSince})`, confidence: a.paneConfidence },
            { source: "agent identities", observedAt: at, value: `binding active, ${a.openRequests} open request(s)`, confidence: "verified" },
          ],
          state: a.presence,
          agent: { name: a.name, key: a.key },
        });
      } else if (!unreadable) out.clear.push({ subject, evidence: [{ source: a.paneSource, observedAt: a.paneAt ?? at, value: `screen readable: ${a.paneReason}`, confidence: a.paneConfidence }] });
    }
  }
  const lane = input.lane;
  if (lane) {
    const subject = "lane:glm-coder";
    const open = lane.rounds.filter((r) => r.state === "working").length;
    if (lane.alive === false && open > 0 && !lane.paused) {
      out.findings.push({
        rule: "lost-heartbeat",
        subject,
        scope: "lane",
        title: `GLM lane heartbeat lost with ${open} round(s) at work`,
        impact: `The GLM lane's service has not fetched since ${lane.heartbeatAt}; ${open} round(s) may be stalled.`,
        responsibleActor: "owner",
        allowedNextAction: "owner_decision",
        evidence: [{ source: lane.evidence.heartbeat.slice(0, 200), observedAt: lane.observedAt, value: `last heartbeat ${lane.heartbeatAt}`, confidence: "inferred" }],
        state: "lost",
      });
    } else if (lane.alive === true || open === 0) out.clear.push({ subject, evidence: [{ source: lane.evidence.heartbeat.slice(0, 200), observedAt: lane.observedAt, value: lane.alive ? `heartbeat ${lane.heartbeatAt}` : "no round at work", confidence: "inferred" }] });
  }
  return input.agents ? out : { ...out, coverage: SOURCE_ERROR };
}

/**
 * Claude Code's own usage-limit or sign-in error on a session's screen. Only these messages count: a
 * network error, an overloaded API or a timeout is not quota exhaustion.
 */
const LIMIT_LINES: Array<{ kind: "usage-limit" | "auth"; re: RegExp }> = [
  { kind: "usage-limit", re: /Claude (?:AI )?usage limit reached/i },
  { kind: "usage-limit", re: /\b(?:5-hour|weekly|session|Opus|Sonnet) limit reached\b/i },
  { kind: "usage-limit", re: /You['’]ve (?:hit|reached) your (?:usage )?limit/i },
  { kind: "auth", re: /Invalid API key\b.*(?:\/login|log ?in)/i },
  { kind: "auth", re: /OAuth token (?:has )?expired/i },
  { kind: "auth", re: /API Error: 401\b.*authentication_error|"type":"authentication_error"/i },
  { kind: "auth", re: /Please run \/login\b/i },
];

export function limitLine(lines: string[] | null): { kind: "usage-limit" | "auth"; line: string } | null {
  if (!lines) return null;
  for (const raw of lines.slice(-30).reverse()) {
    const line = raw.trim();
    for (const p of LIMIT_LINES) if (p.re.test(line)) return { kind: p.kind, line: line.slice(0, 300) };
  }
  return null;
}

export function ruleAccountLimit(input: ProjectInput): RuleResult {
  const out: RuleResult = { rule: "account-limit", findings: [], clear: [] };
  if (!input.agents) return { ...out, coverage: SOURCE_ERROR };
  for (const a of input.agents) {
    const subject = `agent:${a.key}`;
    if (!a.lines) continue;
    const hit = limitLine(a.lines);
    if (hit) {
      out.findings.push({
        rule: "account-limit",
        subject,
        scope: "agent",
        title: `${a.name}: Claude Code reports ${hit.kind === "auth" ? "a sign-in failure" : "a usage limit"}`,
        impact: `${a.name} cannot work on its current account until the limit resets or another account is used; switching accounts is the owner's decision.`,
        responsibleActor: "owner",
        allowedNextAction: "owner_decision",
        evidence: [{ source: `${a.paneSource} (screen text)`, observedAt: a.paneAt ?? iso(input.now), value: `"${hit.line}"`, confidence: "inferred" }],
        state: hit.kind,
        agent: { name: a.name, key: a.key },
      });
    } else out.clear.push({ subject, evidence: [{ source: `${a.paneSource} (screen text)`, observedAt: a.paneAt ?? iso(input.now), value: "no Claude Code usage-limit or sign-in error on screen", confidence: "inferred" }] });
  }
  return out;
}

/**
 * A running session whose agent definition (`--agent X`, tools: line of X) does not allow the commander
 * server's check_inbox / reply_to_message: it is connected, yet every message to it is woken and never read.
 */
export function ruleInboxToolsHidden(input: ProjectInput): RuleResult {
  const out: RuleResult = { rule: "inbox-tools-hidden", findings: [], clear: [] };
  if (!input.agents) return { ...out, coverage: SOURCE_ERROR };
  for (const a of input.agents) {
    if (!a.agentId || a.presence !== "running" || a.inboxBlock === undefined) continue;
    const subject = `agent:${a.agentId}`;
    const b = a.inboxBlock;
    if (!b) {
      out.clear.push({ subject, evidence: [{ source: `launch arguments of ${a.key} and its agent definition`, observedAt: iso(input.now), value: "the commander inbox tools are allowed", confidence: "verified" }] });
      continue;
    }
    out.findings.push({
      rule: "inbox-tools-hidden",
      subject,
      scope: "agent",
      title: `${a.name} cannot read its inbox: its agent definition hides the commander tools`,
      impact: `${toolBlockText(a.name, b)} Until then every message to ${a.name} waits: it is woken and cannot read it.`,
      responsibleActor: "owner",
      allowedNextAction: "owner_decision",
      evidence: [
        { source: `launch arguments of ${a.key}`, observedAt: b.observedAt, value: `--agent ${b.agent}`, confidence: "verified" },
        { source: `${b.definition} (as last imported into Commander)`, observedAt: b.observedAt, value: `tools: ${b.tools.join(", ")}`.slice(0, 600), confidence: "verified" },
      ],
      state: `${b.agent}|${b.missing.join(",")}`,
      agent: { name: a.name, key: a.key },
    });
  }
  return out;
}

const URGENT = new Set(["critical", "high"]);

/** A critical or high message its receiver has not read within the urgent threshold: the owner is told. */
export function ruleUrgentUnread(input: ProjectInput, t0: Thresholds): RuleResult {
  const out: RuleResult = { rule: "urgent-unread", findings: [], clear: [] };
  const at = iso(input.now);
  for (const m of input.messages) {
    if (m.to.agentId.startsWith("principal:") || !URGENT.has(m.priority)) continue;
    if (!UNREAD.includes(m.status) || OWNER_HELD.test(m.waitReason ?? "")) {
      // Read (or closed, or held by the owner's control): an incident about it is over.
      out.clear.push({ subject: `message:${m.id}`, evidence: [{ source: "comms journal", observedAt: at, value: `${m.id} ${m.status}${m.receivedAt ? `, read ${m.receivedAt}` : ""}`, confidence: "verified" }] });
      continue;
    }
    const t = input.agentThresholds?.(m.to.name) ?? t0;
    const waited = age(input.now, m.submittedAt) ?? 0;
    if (waited <= t.urgentAckMs) continue;
    const comm = input.agents?.find((a) => a.agentId === m.to.agentId)?.communication;
    out.findings.push({
      rule: "urgent-unread",
      subject: `message:${m.id}`,
      scope: "message",
      title: `${m.priority} message to ${m.to.name} not read after ${dur(waited)}`,
      impact: `${m.from.name} asked ${m.to.name} with ${m.priority} priority${m.action ? ` to: ${m.action}` : ""}; it has not read it (target ${dur(t.urgentAckMs)}).`,
      responsibleActor: "owner",
      allowedNextAction: "owner_decision",
      evidence: [
        { source: "comms journal", observedAt: at, value: `${m.id} ${m.priority} submitted ${m.submittedAt}, status ${m.status}, ${m.wakes} wake(s), ${m.notices} hook notice(s)`, confidence: "verified" },
        { source: "dispatcher", observedAt: at, value: `waiting because: ${m.waitReason ?? "no delivery step recorded yet"}`.slice(0, 600), confidence: "verified" },
        ...(comm ? [{ source: "communication health", observedAt: at, value: `${comm.state}: ${comm.reason}`.slice(0, 600), confidence: "verified" as const }] : []),
      ],
      state: `${m.id}|${m.status}`,
      agent: refOf(input, m.to.name),
    });
  }
  return out;
}

/**
 * A requested action that was accepted and never started, or is in progress without any update, past the
 * progress threshold: the receiver is asked to report (in_progress, blocked with why, done with evidence).
 */
export function ruleActionStalled(input: ProjectInput, t0: Thresholds): RuleResult {
  const out: RuleResult = { rule: "action-stalled", findings: [], clear: [] };
  const at = iso(input.now);
  for (const m of input.messages) {
    if (m.kind !== "request") continue;
    const t = input.agentThresholds?.(m.to.name) ?? t0;
    const since = m.actionState === "accepted" ? m.acks.execution : (m.actionAt ?? m.acks.execution);
    const limit = m.actionState === "accepted" ? t.progressMs : 2 * t.progressMs;
    const waited = age(input.now, since);
    const open = m.actionState === "accepted" || m.actionState === "in_progress";
    if (!open || (waited !== null && waited <= limit)) {
      // Reported since (blocked, done, declined, or a fresh update), or withdrawn: an incident about it is over.
      if (m.actionState || isClosed(m)) out.clear.push({ subject: `message:${m.id}`, evidence: [{ source: "comms journal", observedAt: at, value: `${m.id}: action ${m.actionState ?? "none"}${m.actionAt ? ` at ${m.actionAt}` : ""}, ${m.status}`, confidence: "verified" }] });
      continue;
    }
    if (waited === null) continue;
    out.findings.push({
      rule: "action-stalled",
      subject: `message:${m.id}`,
      scope: "message",
      title: m.actionState === "accepted" ? `${m.to.name} accepted "${m.action ?? "a request"}" and has not started it` : `${m.to.name}'s "${m.action ?? "request"}" has no update`,
      impact: `${m.from.name} waits on it for ${dur(age(input.now, since) ?? 0)}; no progress is reported.`,
      responsibleActor: m.to.name,
      allowedNextAction: "notify_responsible_agent",
      evidence: [{ source: "comms journal", observedAt: at, value: `${m.id}: action ${m.actionState} since ${since}${m.actionNote ? `; note: ${m.actionNote}` : ""}`.slice(0, 600), confidence: "verified" }],
      state: `${m.id}|${m.actionState}`,
      notice: `Request ${m.id} from ${m.from.name} ("${(m.action ?? "").slice(0, 120)}") is ${m.actionState} since ${since} with no update. Report it with update_action: in_progress, blocked (say why), done (with evidence) or declined (say why).`,
    });
  }
  return out;
}

/** An agent that cannot read its inbox (communication health broken or not connected) while messages wait for it. */
export function ruleCommunicationBroken(input: ProjectInput): RuleResult {
  const out: RuleResult = { rule: "communication-broken", findings: [], clear: [] };
  if (!input.agents) return { ...out, coverage: SOURCE_ERROR };
  const at = iso(input.now);
  for (const a of input.agents) {
    if (!a.agentId || !a.communication) continue;
    const subject = `agent:${a.agentId}`;
    const c = a.communication;
    // A definition that hides the tools has its own incident (inbox-tools-hidden).
    if ((c.state !== "broken" && c.state !== "not_connected") || c.missingTools || c.unread === 0) {
      out.clear.push({ subject, evidence: [{ source: "communication health", observedAt: at, value: `${c.state}, ${c.unread} unread`, confidence: "verified" }] });
      continue;
    }
    out.findings.push({
      rule: "communication-broken",
      subject,
      scope: "agent",
      title: `${a.name} cannot read its inbox (${c.unread} waiting)`,
      impact: c.reason,
      responsibleActor: "owner",
      allowedNextAction: "owner_decision",
      evidence: [{ source: "communication health", observedAt: at, value: `${c.state}: ${c.reason}${c.runtimeStartedAt ? `; runtime started ${c.runtimeStartedAt}` : ""}${c.lastCallAt ? `; last channel call ${c.lastCallAt}` : "; no channel call known"}`.slice(0, 600), confidence: "verified" }],
      state: `${c.state}|${c.runtimeStartedAt ?? "-"}`,
      agent: { name: a.name, key: a.key },
    });
  }
  return out;
}

/** Host or container pressure from the host bridge (disk, memory, load per core). Host-wide, not per project. */
export function ruleHostPressure(servers: HostServerObs[] | null, t: Thresholds, now: number): RuleResult {
  const out: RuleResult = { rule: "host-pressure", findings: [], clear: [] };
  if (!servers) return { ...out, coverage: "not observable: no host bridge is configured (Servers & Docker)" };
  const notes: string[] = [];
  for (const s of servers) {
    // Stale or missing metrics are unknown: they neither raise nor clear an incident.
    if (s.freshness === "stale" || s.freshness === "unknown") {
      notes.push(`${s.id}: metrics ${s.freshness}`);
      continue;
    }
    const src = `host bridge ${s.id} (${s.displayName})`.slice(0, 200);
    const check = (metric: string, value: number | null, limit: number, unit: string, what: string) => {
      const subject = `host:${s.id}:${metric}`;
      if (value === null) return;
      const ev: Evidence = { source: src, observedAt: s.observedAt, value: `${what} ${Math.round(value * 100) / 100}${unit} (threshold ${limit}${unit})`, confidence: "verified" };
      if (value >= limit) {
        out.findings.push({
          rule: "host-pressure",
          subject,
          scope: "host",
          title: `${s.displayName}: ${what} high`,
          impact: `${what} on ${s.displayName} is at ${Math.round(value)}${unit}; agents and builds on it can slow down or fail.`,
          responsibleActor: "owner",
          allowedNextAction: "owner_decision",
          evidence: [ev],
          state: metric,
        });
      } else out.clear.push({ subject, evidence: [ev] });
    };
    for (const d of s.disk) check(`disk:${d.mountPoint}`, d.usedPercent, t.diskPercent, "%", `disk ${d.mountPoint} used`);
    check("memory", s.memoryUsedPercent, t.memPercent, "%", "memory used");
    check("load", s.load1 !== null && s.cores ? s.load1 / s.cores : null, t.loadPerCore, "", "load per core");
  }
  return notes.length ? { ...out, coverage: `partial: ${notes.join("; ")}` } : out;
}

/** Every project rule, in a fixed order. */
export function evaluateProject(input: ProjectInput, t: Thresholds): RuleResult[] {
  return [ruleMessageQueued(input, t), ruleBlockedPrompt(input, t), ruleRuntimeDown(input, t), ruleGlmIdle(input, t), ruleResultWaiting(input, t), rulePrGate(input), ruleLostHeartbeat(input, t), ruleAccountLimit(input), ruleInboxToolsHidden(input), ruleUrgentUnread(input, t), ruleActionStalled(input, t), ruleCommunicationBroken(input)];
}

// ---- incident records ----------------------------------------------------------

const Attempt = z.strictObject({
  n: z.int().min(1),
  at: z.string(),
  idempotencyKey: z.string().max(128),
  result: z.enum(["submitted", "duplicate", "refused"]),
  messageId: z.string().max(40).optional(),
  reason: z.string().max(300).optional(),
});

export const Incident = z.strictObject({
  id: z.string().regex(/^inc_[0-9a-f]{20}$/),
  rule: z.string().max(40),
  /** null: host-wide (not tied to one project). */
  projectId: z.string().max(80).nullable(),
  subject: z.string().max(300),
  scope: z.enum(["agent", "message", "lane", "host", "project"]),
  title: z.string().max(300),
  impact: z.string().max(600),
  responsibleActor: z.string().max(64),
  allowedNextAction: z.enum(["none", "notify_responsible_agent", "owner_decision"]),
  status: z.enum(["open", "resolved"]),
  evidence: z.array(Evidence).max(10),
  firstSeen: z.string(),
  lastSeen: z.string(),
  resolvedAt: z.string().nullable(),
  /** cleared: the condition was observed gone. unobservable: the subject was not seen for the retention window (outcome unknown). */
  resolution: z.strictObject({ kind: z.enum(["cleared", "unobservable"]), evidence: z.array(Evidence).max(10) }).nullable(),
  stateHash: z.string().regex(/^[0-9a-f]{16}$/),
  attempts: z.array(Attempt).max(20),
  nextAttemptAt: z.string().nullable(),
  /** The bounded attempts are used up: the owner decides from here. */
  escalated: z.boolean(),
  /** Why the allowed action was not taken on the last pass (STOP, HOLD, pause, no such agent). */
  suppressed: z.string().max(300).nullable(),
  ownerNotifiedAt: z.string().nullable(),
  ownerNotifiedHash: z.string().max(16).nullable(),
  /** The agent it is about (absent in incidents written before this field). */
  agent: z.strictObject({ name: z.string().max(64), key: z.string().max(300).nullable() }).nullable().optional(),
  /** The owner dismissed it in this state: hidden until its state changes (or it clears and comes back). */
  dismissedHash: z.string().max(16).nullable().optional(),
  /** How many times the owner pressed Retry in this episode (part of the reminders' idempotency keys). */
  retries: z.number().int().min(0).max(1000).optional(),
});
export type Incident = z.infer<typeof Incident>;

const Recovery = z.strictObject({ rule: z.string().max(40), projectId: z.string().max(80).nullable(), openedAt: z.string(), resolvedAt: z.string(), ms: z.number().min(0) });
export type Recovery = z.infer<typeof Recovery>;
const BookFile = z.strictObject({ schemaVersion: z.literal(1), incidents: z.array(Incident).max(5000), recoveries: z.array(Recovery).max(2000) });

export const incidentId = (rule: string, projectId: string | null, subject: string) =>
  `inc_${createHash("sha256").update(`${rule}|${projectId ?? "host"}|${subject}`).digest("hex").slice(0, 20)}`;

export interface ActEnv {
  now: number;
  control: ProjectControl;
  paused: boolean;
  /** Whether an agent of that name exists in the project (one Commander can message). */
  hasAgent(name: string): boolean;
  /** Sends the notice through the shared dispatcher as Commander's service sender. */
  submit(i: Incident, to: string, text: string, idempotencyKey: string): Promise<{ messageId: string; duplicate: boolean }>;
  /** Tells the owner (at most once per unchanged incident state). */
  notifyOwner(i: Incident): void;
}

export interface BookOptions {
  maxAttempts?: number;
  cooldownMs?: number;
  /** Resolved incidents are kept this long (default 14 days), at most `maxResolved` (default 500). */
  retainMs?: number;
  maxResolved?: number;
  /** An open incident whose subject was not evaluated for this long is closed as "unobservable" (default 3 days). */
  unseenMs?: number;
  /** Persist an unchanged open incident's lastSeen at most this often (default 5 min). */
  touchMs?: number;
}

const FILE = ["system", "observe", "incidents.json"];
const hash16 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** The bounded, persisted incident record (one file, one writer: Commander, under a keyed mutex). */
export class IncidentBook {
  private incidents: Incident[] = [];
  private recoveries: Recovery[] = [];
  private readonly o: Required<BookOptions>;
  private savedAt = 0;

  private constructor(
    private readonly files: FileStore,
    opts: BookOptions,
  ) {
    this.o = {
      maxAttempts: opts.maxAttempts ?? 3,
      cooldownMs: opts.cooldownMs ?? 30 * 60_000,
      retainMs: opts.retainMs ?? 14 * 86_400_000,
      maxResolved: opts.maxResolved ?? 500,
      unseenMs: opts.unseenMs ?? 3 * 86_400_000,
      touchMs: opts.touchMs ?? 5 * 60_000,
    };
  }

  static async load(files: FileStore, opts: BookOptions = {}): Promise<IncidentBook> {
    const b = new IncidentBook(files, opts);
    const f = await files.readJson(FILE, BookFile).catch(() => null);
    b.incidents = f?.incidents ?? [];
    b.recoveries = f?.recoveries ?? [];
    return b;
  }

  list(projectId: string | null): { open: Incident[]; resolved: Incident[] } {
    const mine = this.incidents.filter((i) => i.projectId === projectId);
    return {
      open: mine.filter((i) => i.status === "open" && !(i.dismissedHash && i.dismissedHash === i.stateHash)).sort((a, b) => a.firstSeen.localeCompare(b.firstSeen)),
      resolved: mine.filter((i) => i.status === "resolved").sort((a, b) => (b.resolvedAt ?? "").localeCompare(a.resolvedAt ?? "")),
    };
  }

  /**
   * The owner asks for another round: the bounded reminders start again (an escalated incident goes
   * back to Commander's hands), and a dismissal is undone. The caller re-evaluates right away.
   */
  async retry(id: string, now: number): Promise<Incident> {
    const inc = this.incidents.find((i) => i.id === id && i.status === "open");
    if (!inc) throw new Error("no such open incident");
    inc.attempts = [];
    inc.retries = (inc.retries ?? 0) + 1;
    inc.escalated = false;
    inc.nextAttemptAt = null;
    inc.dismissedHash = null;
    inc.ownerNotifiedHash = null;
    await this.save(now);
    return inc;
  }

  /** The owner hides an open incident; it shows again if its state changes or it comes back after clearing. */
  async dismiss(id: string, now: number): Promise<Incident> {
    const inc = this.incidents.find((i) => i.id === id && i.status === "open");
    if (!inc) throw new Error("no such open incident");
    inc.dismissedHash = inc.stateHash;
    inc.nextAttemptAt = null;
    await this.save(now);
    return inc;
  }

  recoveriesOf(projectId: string | null): Recovery[] {
    return this.recoveries.filter((r) => r.projectId === projectId);
  }

  get(id: string): Incident | null {
    return this.incidents.find((i) => i.id === id) ?? null;
  }

  /**
   * Applies one pass of rule results for one scope (a project, or null for the host), takes the allowed
   * actions, and saves when something changed. Returns the incidents that are open after the pass.
   */
  async step(projectId: string | null, results: RuleResult[], env: ActEnv): Promise<Incident[]> {
    const at = iso(env.now);
    let dirty = false;
    const matched = new Set<string>();
    for (const r of results) {
      for (const f of r.findings) {
        const id = incidentId(f.rule, projectId, f.subject);
        matched.add(id);
        const cur = this.incidents.find((i) => i.id === id);
        // A responsible agent that does not exist cannot be told: the owner decides instead.
        let action = f.allowedNextAction;
        let impact = f.impact;
        if (action === "notify_responsible_agent" && !env.hasAgent(f.responsibleActor)) {
          action = "owner_decision";
          impact = `${impact} (no agent called ${f.responsibleActor} is registered in this project, so it cannot be told)`.slice(0, 600);
        }
        const base = { rule: f.rule, projectId, subject: f.subject, scope: f.scope, title: f.title.slice(0, 300), impact: impact.slice(0, 600), responsibleActor: f.responsibleActor.slice(0, 64), allowedNextAction: action, evidence: f.evidence.slice(0, 10), lastSeen: at, agent: f.agent ?? null };
        if (cur && cur.status === "open") {
          const before = cur.stateHash;
          Object.assign(cur, base);
          cur.stateHash = this.hashOf(cur, f.state);
          if (before !== cur.stateHash) dirty = true;
        } else {
          // New, or the same condition back after it was resolved: a new episode under the same id.
          const inc: Incident = { id, ...base, status: "open", firstSeen: at, resolvedAt: null, resolution: null, stateHash: "0000000000000000", attempts: [], nextAttemptAt: null, escalated: false, suppressed: null, ownerNotifiedAt: null, ownerNotifiedHash: null };
          inc.stateHash = this.hashOf(inc, f.state);
          if (cur) this.incidents.splice(this.incidents.indexOf(cur), 1, inc);
          else this.incidents.push(inc);
          dirty = true;
        }
        const inc = this.incidents.find((i) => i.id === id)!;
        if (await this.act(inc, f, env)) dirty = true;
      }
      // Resolved only on positive evidence that the condition is gone.
      for (const c of r.clear) {
        const id = incidentId(r.rule, projectId, c.subject);
        const inc = this.incidents.find((i) => i.id === id && i.status === "open");
        if (!inc || matched.has(id)) continue;
        this.resolve(inc, "cleared", c.evidence.slice(0, 10), env.now);
        dirty = true;
      }
    }
    // Open incidents nobody could evaluate for days: closed as unknown, never as healthy.
    for (const inc of this.incidents) {
      if (inc.projectId !== projectId || inc.status !== "open" || matched.has(inc.id)) continue;
      if (env.now - Date.parse(inc.lastSeen) > this.o.unseenMs) {
        this.resolve(inc, "unobservable", [{ source: "observer", observedAt: at, value: `not evaluated since ${inc.lastSeen}; outcome unknown`, confidence: "inferred" }], env.now);
        dirty = true;
      }
    }
    if (this.prune(env.now)) dirty = true;
    if (dirty || (matched.size && env.now - this.savedAt > this.o.touchMs)) await this.save(env.now);
    return this.incidents.filter((i) => i.projectId === projectId && i.status === "open");
  }

  private hashOf(i: Pick<Incident, "rule" | "subject" | "responsibleActor" | "allowedNextAction" | "escalated" | "suppressed">, state: string): string {
    return hash16(JSON.stringify([i.rule, i.subject, i.responsibleActor, i.allowedNextAction, state, i.escalated, i.suppressed]));
  }

  private resolve(inc: Incident, kind: "cleared" | "unobservable", evidence: Evidence[], now: number): void {
    inc.status = "resolved";
    inc.resolvedAt = iso(now);
    inc.resolution = { kind, evidence };
    inc.nextAttemptAt = null;
    if (kind === "cleared") {
      this.recoveries.push({ rule: inc.rule, projectId: inc.projectId, openedAt: inc.firstSeen, resolvedAt: inc.resolvedAt, ms: Math.max(0, now - Date.parse(inc.firstSeen)) });
      if (this.recoveries.length > 2000) this.recoveries.splice(0, this.recoveries.length - 2000);
    }
  }

  /** The allowed next action for a matching incident, within STOP / HOLD / pause and the attempt bounds. */
  private async act(inc: Incident, f: Finding, env: ActEnv): Promise<boolean> {
    let changed = false;
    const before = inc.stateHash;
    let suppressed: string | null = null;
    const dismissed = !!inc.dismissedHash && inc.dismissedHash === inc.stateHash;
    if (inc.allowedNextAction === "notify_responsible_agent" && !inc.escalated && !dismissed) {
      if (env.paused) suppressed = "AI actions are paused: no agent is notified";
      else if (env.control === "stop") suppressed = "the project is under STOP: no notifications to agents";
      else if (env.control === "hold") suppressed = "the project is under HOLD: only the owner is notified";
      // After the last attempt's cooldown, with the condition still there, the owner decides.
      else if (inc.attempts.length >= this.o.maxAttempts) {
        if (!inc.nextAttemptAt || env.now >= Date.parse(inc.nextAttemptAt)) inc.escalated = true;
      } else if (!inc.nextAttemptAt || env.now >= Date.parse(inc.nextAttemptAt)) {
        const n = inc.attempts.length + 1;
        // Stable per incident episode and attempt: a retry of the same attempt is never a second message.
        const key = `obs-${inc.id.slice(4)}-${Date.parse(inc.firstSeen).toString(36)}${inc.retries ? `-r${inc.retries}` : ""}-${n}`;
        try {
          const r = await env.submit(inc, inc.responsibleActor, f.notice ?? `Commander observer: ${inc.title}. ${inc.impact}`, key);
          inc.attempts.push({ n, at: iso(env.now), idempotencyKey: key, result: r.duplicate ? "duplicate" : "submitted", messageId: r.messageId });
        } catch (e) {
          inc.attempts.push({ n, at: iso(env.now), idempotencyKey: key, result: "refused", reason: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
        }
        inc.nextAttemptAt = iso(env.now + this.o.cooldownMs);
        changed = true;
      }
    }
    if (inc.suppressed !== suppressed) {
      inc.suppressed = suppressed;
      changed = true;
    }
    inc.stateHash = this.hashOf(inc, f.state);
    // The owner hears about what only the owner can resolve, or what Commander could not pass on.
    const ownerNeeded = inc.allowedNextAction === "owner_decision" || inc.escalated || inc.suppressed !== null;
    if (ownerNeeded && !dismissed && inc.ownerNotifiedHash !== inc.stateHash) {
      env.notifyOwner(inc);
      inc.ownerNotifiedHash = inc.stateHash;
      inc.ownerNotifiedAt = iso(env.now);
      changed = true;
    }
    return changed || before !== inc.stateHash;
  }

  /** Open incidents always stay; resolved ones for `retainMs`, at most `maxResolved` (newest first). */
  private prune(now: number): boolean {
    const resolved = this.incidents.filter((i) => i.status === "resolved").sort((a, b) => (b.resolvedAt ?? "").localeCompare(a.resolvedAt ?? ""));
    const keep = new Set(resolved.filter((i) => now - Date.parse(i.resolvedAt ?? "") < this.o.retainMs).slice(0, this.o.maxResolved).map((i) => i.id));
    const next = this.incidents.filter((i) => i.status === "open" || keep.has(i.id));
    const before = this.recoveries.length;
    this.recoveries = this.recoveries.filter((r) => now - Date.parse(r.resolvedAt) < this.o.retainMs);
    if (next.length === this.incidents.length && before === this.recoveries.length) return false;
    this.incidents = next;
    return true;
  }

  private async save(now: number): Promise<void> {
    await this.files.mutex.run("observe:incidents", async () => {
      await this.files.writeJson(FILE, BookFile, { schemaVersion: 1, incidents: this.incidents.slice(-5000), recoveries: this.recoveries.slice(-2000) });
    });
    this.savedAt = now;
  }
}
