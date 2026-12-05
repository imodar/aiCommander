import { isClosed } from "../comms/journal";
import { createHash } from "node:crypto";
import type { GitHubPull, Project, ProjectId } from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import type { InfraMonitor } from "@aicommander/monitoring";
import type { CommsContext } from "../app";
import type { MessageView } from "../comms/dispatcher";
import type { Sender } from "../comms/journal";
import { classifyPane, type PaneClass } from "../comms/pane";
import type { AgentIdentity } from "../comms/identity";
import type { ToolBlock } from "../comms/tool-access";
import type { CommHealth } from "../comms/health";
import type { LaneView } from "../direct/glm-lane";
import type { DirectService, LiveSession } from "../direct/service";
import type { GitHubClient } from "../github/client";
import { evaluateProject, type AgentObs, type HostServerObs, type Incident, type IncidentBook, type ProjectInput, ruleHostPressure, type RuleResult, type Thresholds, DEFAULT_THRESHOLDS } from "./incidents";
import type { ChannelReconciler } from "./reconcile";

/*
 * The observer: Commander watching the existing agent factory from the server, independent of any
 * browser. Every AICOMMANDER_OBSERVE_SECONDS (default 30, 0 = off) it reads, for each project that is
 * not archived, what already exists - the Direct sessions and their screens, the dispatcher's queue and
 * last wake checks, the agent identities, the GLM lane's files, the host bridge, and (rarely, cached)
 * GitHub's open PRs - then runs the deterministic incident rules (incidents.ts).
 *
 * It only observes and reports. It never schedules product work (plusINTRANET's orchestrator, Team Lead
 * and GLM lane own dispatch), never types into a session, and the only messages it sends are incident
 * notices through the shared dispatcher, within the project's controls.
 *
 * Every value carries its source and when it was observed; terminal text and file timestamps are
 * "inferred"; anything not observed stays null / "unknown", never idle or healthy. Samples are not
 * stored: only the last value and a few aggregates per agent live in memory.
 */

export type Confidence = "verified" | "reported" | "inferred";

export interface WorkerEvidence {
  field: string;
  source: string;
  observedAt: string | null;
  confidence: Confidence;
}

/** One agent that is actually there (a session, a GLM round, the GLM lane service), never a definition. */
export interface WorkerRow {
  key: string;
  kind: "session" | "glm-round" | "service";
  agentId: string | null;
  name: string;
  role: string | null;
  parent: string | null;
  runtime: "claude-code" | "glm" | "shell" | "unknown";
  model: string | null;
  account: string | null;
  location: { source: string; label: string; kind: string; path: string | null } | null;
  task: string | null;
  branch: string | null;
  pr: { number: number; url: string; headSha: string; checks: string | null } | null;
  sha: string | null;
  startedAt: string | null;
  elapsedMs: number | null;
  /** Last time it was seen present and readable. */
  lastHeartbeatAt: string | null;
  /** Last time anything it shows or sends changed (its screen, its messages). */
  lastActivityAt: string | null;
  /** Last reported step forward (an action it marked in progress or done, a GLM commit). */
  lastProgressAt: string | null;
  state: PaneClass | "working" | "alive" | "paused" | "heartbeat-lost" | "unknown";
  waitReason: string | null;
  responsible: string | null;
  unread: number | null;
  openRequests: number | null;
  channel: "connected" | "not connected" | null;
  /** Can it read its inbox (verified / unverified / broken / not_connected), from evidence. */
  communication: CommHealth | null;
  /** Its messages, from the journal: last read, read latency, read requests not started, actions in flight. */
  messaging: MessagingStats | null;
  evidence: WorkerEvidence[];
}

export interface AgentDefinition {
  name: string;
  subagent: string;
  path: string;
  description: string;
  declaredModel: string | null;
}

export interface MessagingStats {
  /** Its own last read (check_inbox) of a message. */
  lastAckAt: string | null;
  /** Median and slowest time from stored to its read, over its messages still in the journal. */
  readLatencyP50Ms: number | null;
  readLatencyMaxMs: number | null;
  /** Requests it read but did not accept, start or decline yet. */
  readNotStarted: number;
  /** Requests accepted, in progress or blocked. */
  actionsInFlight: number;
  /** Notices given through its hooks (no typing) and typed wakes, over its unread messages. */
  notices: number;
  wakes: number;
}

/** What a GLM lane can do now and why capacity is idle (from its own files: inferred, not reported by it). */
export function glmCapacity(lane: LaneView, tlActivityAt: string | null, now: number) {
  const result = (r: LaneView["rounds"][number]) => /\bresult=(\S+)/.exec(r.outcome ?? "")?.[1] ?? null;
  const day = now - 86_400_000;
  const hour = now - 3_600_000;
  const working = lane.rounds.filter((r) => r.state === "working");
  const queued = lane.rounds.filter((r) => r.state === "queued");
  const answered = lane.rounds.filter((r) => r.state === "answered" && r.outcomeAt);
  const lanes = lane.parallel;
  const idle = lanes !== null ? Math.max(0, lanes - working.length) : null;
  const reasons: string[] = [];
  if (idle) {
    if (lane.paused) reasons.push(`paused: ${lane.paused}`);
    if (lane.alive === false) reasons.push("its heartbeat is lost (the lane service may not run)");
    if (lane.dailyCap !== null && lane.startedToday >= lane.dailyCap) reasons.push(`daily cap reached (${lane.startedToday}/${lane.dailyCap})`);
    if (!queued.length && !reasons.length) reasons.push("no request waits for it (nothing was sent to the lane)");
    if (queued.length && !reasons.length) reasons.push(`${queued.length} request(s) wait but are not started yet`);
  }
  return {
    lanes,
    active: working.length,
    idle,
    running: working.map((r) => ({ id: r.id, role: r.role, branch: r.branch, startedAt: r.startedAt })),
    queued: queued.map((r) => ({ id: r.id, requestedAt: r.requestedAt })),
    completedToday: answered.filter((r) => Date.parse(r.outcomeAt!) >= day && result(r) === "done").length,
    failedToday: answered.filter((r) => Date.parse(r.outcomeAt!) >= day && result(r) !== null && result(r) !== "done").length,
    // An answered round newer than the Team Lead's last observed activity: its result waits to be picked up.
    awaitingReview: answered.filter((r) => tlActivityAt === null || r.outcomeAt! > tlActivityAt).map((r) => ({ id: r.id, result: result(r), at: r.outcomeAt })),
    throughput: { lastHour: answered.filter((r) => Date.parse(r.outcomeAt!) >= hour).length, last24h: answered.filter((r) => Date.parse(r.outcomeAt!) >= day).length },
    idleReasons: reasons,
    startedToday: lane.startedToday,
    dailyCap: lane.dailyCap,
  };
}

export function messagingStats(agentId: string, messages: MessageView[]): MessagingStats {
  const to = messages.filter((m) => m.to.agentId === agentId);
  const read = to.filter((m) => m.receivedAt);
  const lat = percentiles(read.map((m) => Date.parse(m.receivedAt!) - Date.parse(m.submittedAt)));
  const unread = to.filter((m) => !m.receivedAt && !isClosed(m));
  return {
    lastAckAt: read.map((m) => m.receivedAt!).sort().at(-1) ?? null,
    readLatencyP50Ms: lat.p50Ms,
    readLatencyMaxMs: lat.maxMs,
    readNotStarted: to.filter((m) => m.kind === "request" && m.receivedAt && !m.actionState && !isClosed(m)).length,
    actionsInFlight: to.filter((m) => m.kind === "request" && (m.actionState === "accepted" || m.actionState === "in_progress" || m.actionState === "blocked")).length,
    notices: unread.reduce((n, m) => n + (m.notices ?? 0), 0),
    wakes: unread.reduce((n, m) => n + m.wakes, 0),
  };
}

interface Track {
  cls: PaneClass;
  since: number;
  at: number;
  hash: string | null;
  activityAt: number | null;
  heartbeatAt: number | null;
}

interface Snapshot {
  projectId: string;
  at: number;
  agents: AgentObs[];
  agentsError: string | null;
  rows: WorkerRow[];
  lane: LaneView | null;
  messages: MessageView[];
  tlActivityAt: string | null;
  github: GitHubObs | null;
  githubError: string | null;
}

interface GitHubObs {
  observedAt: string;
  repo: string;
  pulls: GitHubPull[];
}

export interface ObserverDeps {
  store: CommanderStore;
  direct: Pick<DirectService, "live" | "glmLane">;
  comms: () => CommsContext | undefined;
  /** Agent Channel auto-connect (runs only when the owner enabled it and AI actions are not paused). */
  reconciler?: ChannelReconciler | null;
  infra: () => InfraMonitor | null;
  /** The project's repository and GitHub client, if any (ctx.githubBindings.resolve). */
  github?: (project: Project) => Promise<{ repo: string; client: GitHubClient | null } | null>;
  definitions?: (projectId: string) => Promise<AgentDefinition[]>;
  /** Whether a running agent's definition hides its commander inbox tools (read-only, cached by the reader). */
  inboxTools?: (agent: AgentIdentity) => Promise<ToolBlock | null>;
  book: IncidentBook;
  paused: () => boolean;
  /** Owner notification for an incident (at most once per unchanged incident state; decided by the book). */
  notifyOwner: (projectId: string | null, incident: Incident) => void;
  thresholds?: Thresholds;
  /** The owner's thresholds for a project, and for messages to one of its agents (observe/thresholds.ts). */
  thresholdsFor?: (projectId: string) => Thresholds;
  agentThresholds?: (projectId: string, name: string) => Thresholds;
  /** Loop interval: also what "live" / "fresh" / "stale" mean for its observations. */
  intervalMs: number;
  /** How often GitHub is asked for open PRs per project (default 10 min; 0 = never). */
  githubEveryMs?: number;
  now?: () => number;
}

/** The sender of incident notices: Commander itself, never a person or an agent. */
export const OBSERVER_SENDER: Sender = { kind: "service", id: "commander-observer", name: "Commander observer" };
const SERVICE_ACTOR = { kind: "service" as const, id: "commander-observer", displayName: "Commander (automatic)" };

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
const latest = (...xs: Array<string | null | undefined>) => xs.filter((x): x is string => !!x).sort().at(-1) ?? null;
const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

function percentiles(values: number[]): { count: number; p50Ms: number | null; p90Ms: number | null; maxMs: number | null } {
  const v = values.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const at = (p: number) => (v.length ? v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))]! : null);
  return { count: v.length, p50Ms: at(50), p90Ms: at(90), maxMs: v.length ? v[v.length - 1]! : null };
}

export class Observer {
  private readonly tracks = new Map<string, Track>();
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly coverage = new Map<string, { at: string; rules: Array<{ rule: string; note: string }> }>();
  private readonly github = new Map<string, { at: number; value: GitHubObs | null; error: string | null }>();
  /** CI wait per PR head (first seen pending → first seen finished), in memory, bounded. */
  private readonly ci = new Map<string, { pid: string; pendingAt: number; doneAt: number | null }>();
  private hostCoverage: { at: string; note: string } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private readonly t: Thresholds;
  private readonly now: () => number;

  constructor(private readonly deps: ObserverDeps) {
    this.t = deps.thresholds ?? DEFAULT_THRESHOLDS;
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.timer || this.deps.intervalMs <= 0) return;
    this.timer = setInterval(() => void this.tick().catch(() => undefined), this.deps.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }

  get active(): boolean {
    return this.timer !== null;
  }

  /** One pass over every project that is not archived (serialized: a slow pass is never overlapped). */
  async tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      for (const project of await this.deps.store.listProjects()) {
        if (project.status === "archived") continue;
        try {
          const snap = await this.collect(project, true);
          await this.reconcile(project.id, snap);
          await this.evaluate(project.id, snap);
        } catch {
          /* one project's failure does not stop the others; its incidents stay as they were */
        }
      }
      await this.evaluateHost().catch(() => undefined);
    })();
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  /** Agent Channel setup, moved out of GET /live: only with automatic connection on and AI actions not paused. */
  private async reconcile(pid: string, snap: Snapshot & { live?: LiveSession[] }): Promise<void> {
    const r = this.deps.reconciler;
    if (!r || !r.autoConnect || this.deps.paused() || !snap.live) return;
    await r.reconcile(pid as ProjectId, snap.live, { actor: SERVICE_ACTOR }, "auto").catch(() => undefined);
  }

  // ---- observation ---------------------------------------------------------------

  /**
   * Reads one project's agents. `refresh` (the loop only) also records agent identities from the
   * channel members; a GET never writes.
   */
  async collect(project: Project, refresh: boolean): Promise<Snapshot & { live?: LiveSession[] }> {
    const pid = project.id;
    const now = this.now();
    const at = iso(now)!;
    const comms = this.deps.comms();
    if (refresh) await comms?.refreshAgents(pid).catch(() => undefined);
    let live: Awaited<ReturnType<DirectService["live"]>> | null = null;
    let agentsError: string | null = null;
    try {
      live = await this.deps.direct.live(pid);
    } catch (e) {
      agentsError = e instanceof Error ? e.message.slice(0, 300) : "error";
    }
    const lane = await this.deps.direct.glmLane(pid).catch(() => null);
    const identities = comms?.agents.list(pid) ?? [];
    const messages = comms?.dispatcher.list({ projectId: pid }) ?? [];
    const gh = await this.githubOf(project);
    const pulls = gh.value?.pulls ?? [];

    const agents: AgentObs[] = [];
    const rows: WorkerRow[] = [];
    const seen = new Set<string>();
    const okSources = new Set((live?.sources ?? []).filter((s) => s.state === "ok").map((s) => s.id));

    const work = (agentId: string | null) => {
      if (!agentId) return { unread: 0, openRequests: 0, activity: null as string | null, progress: null as string | null, oldestWait: null as string | null };
      const to = messages.filter((m) => m.to.agentId === agentId);
      const unreadMsgs = to.filter((m) => !m.receivedAt && !isClosed(m)).sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
      const openRequests = to.filter((m) => m.kind === "request" && !isClosed(m) && m.actionState !== "done" && m.actionState !== "declined").length;
      let activity: string | null = null;
      let progress: string | null = null;
      for (const m of messages) if (m.from.id === agentId) activity = latest(activity, m.submittedAt);
      for (const m of to) {
        const st = comms?.dispatcher.get(m.id);
        activity = latest(activity, m.receivedAt, m.repliedAt, st?.actionAt);
        if (st?.actionAt && (st.actionState === "in_progress" || st.actionState === "done")) progress = latest(progress, st.actionAt);
      }
      return { unread: unreadMsgs.length, openRequests, activity, progress, oldestWait: unreadMsgs[0]?.waitReason ?? null };
    };

    const track = (key: string, cls: PaneClass, lines: string[] | null, readable: boolean): Track => {
      const tk = `${pid}|${key}`;
      const prev = this.tracks.get(tk);
      const tr: Track = prev && prev.cls === cls ? { ...prev } : { cls, since: now, at: now, hash: prev?.hash ?? null, activityAt: prev?.activityAt ?? null, heartbeatAt: prev?.heartbeatAt ?? null };
      tr.at = now;
      if (lines) {
        const h = sha(lines.join("\n"));
        // A changed screen is activity; the first sight is not (when it last changed before that is unknown).
        if (tr.hash !== null && tr.hash !== h) tr.activityAt = now;
        tr.hash = h;
      }
      if (readable) tr.heartbeatAt = now;
      this.tracks.set(tk, tr);
      return tr;
    };

    const verdictFor = (agentId: string | null) => {
      const v = agentId ? comms?.dispatcher.lastVerdict.get(agentId) : undefined;
      return v && now - Date.parse(v.at) < 2 * Math.max(this.deps.intervalMs, 60_000) && v.cls !== "unknown" ? v : null;
    };

    for (const s of live?.sessions ?? []) {
      const key = `${s.source}/${s.name}`;
      seen.add(key);
      const ident = identities.find((a) => a.source === s.source && a.session === s.name) ?? null;
      let v = classifyPane({ command: s.command, lines: s.preview, dead: !s.running });
      let paneSource = `tmux screen of ${s.sourceLabel}/${s.name}`;
      let paneAt = at;
      const fromDispatcher = v.cls === "unknown" ? verdictFor(ident?.agentId ?? null) : null;
      if (fromDispatcher) {
        v = fromDispatcher;
        paneSource = "dispatcher wake check";
        paneAt = fromDispatcher.at;
      }
      const tr = track(key, v.cls, s.preview, s.running && v.cls !== "unknown");
      const w = work(ident?.agentId ?? null);
      let inboxBlock: ToolBlock | null | undefined;
      if (ident && s.running && this.deps.inboxTools) inboxBlock = await this.deps.inboxTools(ident).catch(() => undefined);
      const conf: Confidence = v.cls === "dead" || v.cls === "shell" ? "verified" : "inferred";
      agents.push({
        key,
        agentId: ident?.agentId ?? null,
        name: ident?.name ?? s.name,
        binding: ident?.binding.state ?? null,
        presence: s.running ? "running" : "stopped",
        pane: v.cls,
        paneReason: v.reason,
        paneSource,
        paneConfidence: conf === "verified" ? "verified" : "inferred",
        paneSince: iso(tr.since),
        paneAt,
        lines: s.preview,
        unread: w.unread,
        openRequests: w.openRequests,
        ...(inboxBlock !== undefined ? { inboxBlock } : {}),
        ...(ident && comms?.health ? { communication: comms.health(ident) } : {}),
      });
      const startedAt = latest(s.createdAt, s.native?.startedAt);
      const activity = latest(iso(tr.activityAt), w.activity);
      const wait = waitOf(v.cls, w.unread, w.oldestWait);
      rows.push({
        key,
        kind: "session",
        agentId: ident?.agentId ?? null,
        name: ident?.name ?? s.title,
        role: null,
        parent: null,
        runtime: v.cls.startsWith("claude-") || s.claude ? "claude-code" : v.cls === "shell" ? "shell" : "unknown",
        model: null,
        account: ident?.binding.account ?? s.native?.account ?? s.direct?.account ?? null,
        location: { source: s.source, label: s.sourceLabel, kind: s.sourceKind, path: s.path || null },
        task: null,
        // A session's branch is not read (its folder may live in a container), so no PR is matched.
        branch: null,
        pr: null,
        sha: null,
        startedAt,
        elapsedMs: startedAt ? Math.max(0, now - Date.parse(startedAt)) : null,
        lastHeartbeatAt: iso(tr.heartbeatAt),
        lastActivityAt: activity,
        lastProgressAt: w.progress,
        state: v.cls,
        waitReason: wait.reason,
        responsible: wait.responsible,
        unread: ident ? w.unread : null,
        openRequests: ident ? w.openRequests : null,
        channel: ident?.channelMemberId ? "connected" : "not connected",
        communication: ident ? (comms?.health?.(ident) ?? null) : null,
        messaging: ident ? messagingStats(ident.agentId, messages) : null,
        evidence: [
          { field: "state", source: paneSource, observedAt: paneAt, confidence: conf },
          { field: "startedAt", source: "tmux session creation time / Commander's last start", observedAt: at, confidence: "verified" },
          { field: "lastActivityAt", source: "screen changes between observer passes and the agent's own journal events", observedAt: at, confidence: "inferred" },
          ...(w.progress ? [{ field: "lastProgressAt", source: "action states the agent reported (update_action)", observedAt: at, confidence: "reported" as const }] : []),
        ],
      });
    }

    // Registered agents whose session was not listed: gone (its source was read) or unreadable.
    for (const a of identities) {
      const key = `${a.source}/${a.session}`;
      if (seen.has(key)) continue;
      const readable = live !== null && okSources.has(a.source);
      const cls: PaneClass = readable ? "dead" : "unknown";
      const reason = readable ? "its tmux session is not there" : live ? "its session source could not be read" : `the project's sessions could not be listed${agentsError ? `: ${agentsError}` : ""}`;
      const fromDispatcher = cls === "unknown" ? verdictFor(a.agentId) : null;
      const tr = track(key, fromDispatcher?.cls ?? cls, null, false);
      const w = work(a.agentId);
      agents.push({
        key,
        agentId: a.agentId,
        name: a.name,
        binding: a.binding.state,
        presence: readable ? "missing" : "unreadable",
        pane: fromDispatcher?.cls ?? cls,
        paneReason: fromDispatcher?.reason ?? reason,
        paneSource: fromDispatcher ? "dispatcher wake check" : "tmux session list",
        paneConfidence: readable ? "verified" : "inferred",
        paneSince: iso(tr.since),
        paneAt: fromDispatcher?.at ?? at,
        lines: null,
        unread: w.unread,
        openRequests: w.openRequests,
      });
      const wait = waitOf(fromDispatcher?.cls ?? cls, w.unread, w.oldestWait);
      rows.push({
        key,
        kind: "session",
        agentId: a.agentId,
        name: a.name,
        role: null,
        parent: null,
        runtime: "unknown",
        model: null,
        account: a.binding.account,
        location: { source: a.source, label: a.source, kind: a.host.kind, path: a.host.workdir ?? null },
        task: null,
        branch: null,
        pr: null,
        sha: null,
        startedAt: null,
        elapsedMs: null,
        lastHeartbeatAt: iso(tr.heartbeatAt),
        lastActivityAt: latest(iso(tr.activityAt), w.activity),
        lastProgressAt: w.progress,
        state: fromDispatcher?.cls ?? cls,
        waitReason: wait.reason,
        responsible: wait.responsible,
        unread: w.unread,
        openRequests: w.openRequests,
        channel: a.channelMemberId ? "connected" : "not connected",
        communication: comms?.health?.(a) ?? null,
        messaging: messagingStats(a.agentId, messages),
        evidence: [{ field: "state", source: readable ? "tmux session list" : "session source", observedAt: at, confidence: readable ? "verified" : "inferred" }],
      });
    }

    // The GLM lane: its service, and each round at work (its own runtime, started by the lane, not by Commander).
    if (lane) {
      const laneState = lane.paused ? "paused" : lane.alive === true ? "alive" : lane.alive === false ? "heartbeat-lost" : "unknown";
      rows.push({
        key: "glm/lane",
        kind: "service",
        agentId: null,
        name: lane.name,
        role: "GLM coder lane (service)",
        parent: null,
        runtime: "glm",
        model: null,
        account: null,
        location: { source: "glm-lane", label: lane.name, kind: "service", path: null },
        task: null,
        branch: null,
        pr: null,
        sha: null,
        startedAt: null,
        elapsedMs: null,
        lastHeartbeatAt: lane.heartbeatAt,
        lastActivityAt: latest(...lane.rounds.map((r) => r.updatedAt)),
        lastProgressAt: null,
        state: laneState,
        waitReason: lane.paused ? `paused: ${lane.paused}` : null,
        responsible: lane.paused ? "owner" : null,
        unread: null,
        openRequests: null,
        channel: null,
        communication: null,
        messaging: null,
        evidence: [{ field: "lastHeartbeatAt", source: lane.evidence.heartbeat, observedAt: lane.observedAt, confidence: "inferred" }],
      });
      for (const r of lane.rounds.filter((x) => x.state === "working")) {
        const pull = r.branch ? (pulls.find((p) => p.headRef === r.branch) ?? null) : null;
        rows.push({
          key: `glm/${r.id}`,
          kind: "glm-round",
          agentId: null,
          name: r.id,
          role: r.role,
          parent: lane.name,
          runtime: "glm",
          model: null,
          account: null,
          location: { source: "glm-lane", label: lane.name, kind: "clone", path: null },
          task: r.summary || null,
          branch: r.branch,
          pr: pull ? { number: pull.number, url: pull.htmlUrl, headSha: pull.headSha, checks: pull.checks?.state ?? null } : null,
          sha: pull?.headSha ?? null,
          startedAt: r.startedAt,
          elapsedMs: r.startedAt ? Math.max(0, now - Date.parse(r.startedAt)) : null,
          lastHeartbeatAt: lane.heartbeatAt,
          lastActivityAt: r.updatedAt,
          lastProgressAt: r.commits.length ? r.updatedAt : null,
          state: "working",
          waitReason: null,
          responsible: null,
          unread: null,
          openRequests: null,
          channel: null,
        communication: null,
        messaging: null,
          evidence: [
            { field: "startedAt", source: "creation time of the round's clone", observedAt: lane.observedAt, confidence: "inferred" },
            { field: "lastProgressAt", source: "the clone's last commit or file change", observedAt: lane.observedAt, confidence: "inferred" },
            ...(pull ? [{ field: "pr", source: `GitHub open PRs (head branch ${r.branch})`, observedAt: gh.value!.observedAt, confidence: "verified" as const }] : []),
          ],
        });
      }
    }

    // The Team Lead's last activity: its screen changing, or its own journal events.
    const tl = rows.find((r) => r.kind === "session" && r.name === "tl");
    const snap: Snapshot & { live?: LiveSession[] } = {
      projectId: pid,
      at: now,
      agents,
      agentsError,
      rows,
      lane,
      messages,
      tlActivityAt: tl?.lastActivityAt ?? null,
      github: gh.value,
      githubError: gh.error,
      ...(live ? { live: live.sessions } : {}),
    };
    this.snapshots.set(pid, snap);
    return snap;
  }

  /** Open PRs, at most every `githubEveryMs` per project (the client caches too); never without a client. */
  private async githubOf(project: Project): Promise<{ value: GitHubObs | null; error: string | null }> {
    const every = this.deps.githubEveryMs ?? 10 * 60_000;
    const hit = this.github.get(project.id);
    if (!this.deps.github || every <= 0) return { value: null, error: null };
    if (hit && this.now() - hit.at < every) return hit;
    let entry: { at: number; value: GitHubObs | null; error: string | null };
    try {
      const r = await this.deps.github(project);
      if (!r?.client) entry = { at: this.now(), value: null, error: r ? "no GitHub client for this project" : null };
      else {
        const pulls = await r.client.pulls(r.repo);
        entry = { at: this.now(), value: { observedAt: iso(this.now())!, repo: r.repo, pulls }, error: null };
        this.trackCi(project.id, pulls);
      }
    } catch (e) {
      entry = { at: this.now(), value: hit?.value ?? null, error: e instanceof Error ? e.message.slice(0, 200) : "error" };
    }
    this.github.set(project.id, entry);
    return entry;
  }

  private trackCi(pid: string, pulls: GitHubPull[]): void {
    const now = this.now();
    for (const p of pulls) {
      const state = p.checks?.state;
      if (!state) continue;
      const k = `${pid}|${p.headSha}`;
      const cur = this.ci.get(k);
      if (state === "pending" && !cur) this.ci.set(k, { pid, pendingAt: now, doneAt: null });
      else if (cur && cur.doneAt === null && state !== "pending") cur.doneAt = now;
    }
    while (this.ci.size > 500) this.ci.delete(this.ci.keys().next().value!);
  }

  // ---- incidents -----------------------------------------------------------------

  private input(pid: string, snap: Snapshot): ProjectInput {
    return {
      projectId: pid,
      now: this.now(),
      agents: snap.agents,
      agentsError: snap.agentsError ?? undefined,
      messages: snap.messages,
      lane: snap.lane,
      tlActivityAt: snap.tlActivityAt,
      github: snap.github ? { observedAt: snap.github.observedAt, pulls: snap.github.pulls.length } : null,
      ...(this.deps.agentThresholds ? { agentThresholds: (name: string) => this.deps.agentThresholds!(pid, name) } : {}),
    };
  }

  /** Runs the rules on a snapshot and takes the allowed actions (the loop only; a GET never acts). */
  async evaluate(pid: string, snap: Snapshot): Promise<Incident[]> {
    const results = evaluateProject(this.input(pid, snap), this.deps.thresholdsFor?.(pid) ?? this.t);
    this.coverage.set(pid, { at: iso(this.now())!, rules: coverageOf(results) });
    const comms = this.deps.comms();
    return this.deps.book.step(pid, results, {
      now: this.now(),
      control: comms?.controls.state(pid) ?? "none",
      paused: this.deps.paused(),
      hasAgent: (name) => !!comms?.agents.byName(pid, name),
      submit: async (_i, to, text, idempotencyKey) => {
        if (!comms) throw new Error("messages to agents are not available on this server");
        const r = await comms.dispatcher.submit({ projectId: pid, from: OBSERVER_SENDER, to, text, kind: "message", idempotencyKey });
        return { messageId: r.message.id, duplicate: r.duplicate };
      },
      notifyOwner: (i) => this.deps.notifyOwner(pid, i),
    });
  }

  private hostServers(): HostServerObs[] | null {
    const infra = this.deps.infra();
    if (!infra) return null;
    const out: HostServerObs[] = [];
    for (const s of infra.listServers().data ?? []) {
      try {
        const m = infra.hostMetrics(s.id);
        out.push({
          id: s.id,
          displayName: s.displayName,
          observedAt: m.data?.sampledAt ?? m.observedAt,
          freshness: m.data ? m.freshness : "unknown",
          disk: (m.data?.filesystems ?? []).map((f) => ({ mountPoint: f.mountPoint, usedPercent: f.usedPercent })),
          memoryUsedPercent: m.data?.memory.usedPercent ?? null,
          load1: m.data?.cpu.load1 ?? null,
          cores: m.data?.cpu.logicalCores ?? null,
        });
      } catch {
        out.push({ id: s.id, displayName: s.displayName, observedAt: iso(this.now())!, freshness: "unknown", disk: [], memoryUsedPercent: null, load1: null, cores: null });
      }
    }
    return out;
  }

  async evaluateHost(): Promise<Incident[]> {
    const r = ruleHostPressure(this.hostServers(), this.t, this.now());
    this.hostCoverage = { at: iso(this.now())!, note: r.coverage ?? "observed" };
    return this.deps.book.step(null, [r], {
      now: this.now(),
      control: "none",
      paused: this.deps.paused(),
      hasAgent: () => false,
      submit: async () => {
        throw new Error("host incidents notify the owner only");
      },
      notifyOwner: (i) => this.deps.notifyOwner(null, i),
    });
  }

  // ---- read views (no side effects beyond in-memory tracking) -------------------------

  private fresh(at: number): "live" | "fresh" | "stale" {
    const a = this.now() - at;
    const iv = Math.max(this.deps.intervalMs, 30_000);
    return a <= 2 * iv ? "live" : a <= 6 * iv ? "fresh" : "stale";
  }

  /** The last snapshot when it is recent, else a new read (without writing anything). */
  private async snapshot(project: Project): Promise<Snapshot> {
    const s = this.snapshots.get(project.id);
    if (s && this.now() - s.at <= 2 * Math.max(this.deps.intervalMs, 30_000)) return s;
    return this.collect(project, false);
  }

  async agentsView(project: Project) {
    const snap = await this.snapshot(project);
    const definitions = (await this.deps.definitions?.(project.id).catch(() => [])) ?? [];
    return {
      observedAt: iso(snap.at)!,
      freshness: this.fresh(snap.at),
      agents: snap.rows,
      /** Agent files (.claude/agents): what can be started, never shown as running. */
      definitions: definitions.map((d) => ({ ...d, kind: "definition" as const, running: false as const })),
      errors: [...(snap.agentsError ? [`sessions: ${snap.agentsError}`] : []), ...(snap.githubError ? [`github: ${snap.githubError}`] : [])],
      notObservable: [
        "model: Claude Code does not report its model to Commander; a GLM round's model is in the lane's private runner config",
        "branch, PR and SHA of a Claude Code session: its folder may live in a container; only GLM rounds' branches are read",
        "parent of a session (which agent started it) and subagents started inside a session (its own Agent tool)",
        "task of a Claude Code session: only GLM rounds carry one (their request file)",
      ],
    };
  }

  incident(id: string) {
    return this.deps.book.get(id);
  }

  async retry(id: string) {
    return this.deps.book.retry(id, this.now());
  }

  async dismiss(id: string) {
    return this.deps.book.dismiss(id, this.now());
  }

  /** One pass for one project now (the owner pressed Retry), the same as the loop's. */
  async recheck(project: Project): Promise<void> {
    const snap = await this.collect(project, true);
    await this.evaluate(project.id, snap);
  }

  incidentsView(projectId: string) {
    const mine = this.deps.book.list(projectId);
    const host = this.deps.book.list(null);
    const cov = this.coverage.get(projectId);
    return {
      open: mine.open,
      resolved: mine.resolved.slice(0, 50),
      host: { open: host.open, resolved: host.resolved.slice(0, 20), coverage: this.hostCoverage },
      evaluatedAt: cov?.at ?? null,
      coverage: cov?.rules ?? [{ rule: "*", note: `not evaluated yet: the observer loop ${this.active ? "has not finished a pass" : "is off (AICOMMANDER_OBSERVE_SECONDS=0)"}` }],
    };
  }

  async metricsView(project: Project) {
    const comms = this.deps.comms();
    const messages = comms?.dispatcher.list({ projectId: project.id }) ?? [];
    const toAgents = messages.filter((m) => !m.to.agentId.startsWith("principal:"));
    const read = toAgents.filter((m) => m.receivedAt).map((m) => Date.parse(m.receivedAt!) - Date.parse(m.submittedAt));
    const replied = toAgents.filter((m) => m.repliedAt).map((m) => Date.parse(m.repliedAt!) - Date.parse(m.submittedAt));
    const unread = toAgents.filter((m) => !m.receivedAt && !isClosed(m)).sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
    const rec = this.deps.book.recoveriesOf(project.id);
    const byRule: Record<string, ReturnType<typeof percentiles>> = {};
    for (const rule of new Set(rec.map((r) => r.rule))) byRule[rule] = percentiles(rec.filter((r) => r.rule === rule).map((r) => r.ms));
    const snap = this.snapshots.get(project.id) ?? null;
    const lane = snap?.lane ?? (await this.deps.direct.glmLane(project.id).catch(() => null));
    const ci = [...this.ci.values()].filter((c) => c.pid === project.id);
    const gh = this.github.get(project.id);
    const notObservable = [
      "review wait: Commander does not read PR reviews or review requests",
      "gate wait: branch protection and required checks are not read, so when a PR became ready for its gate is unknown",
      "rework and verified outcomes: need linked task, review and CI evidence",
      "token usage and cost per account",
    ];
    if (!gh?.value) notObservable.push(`CI wait: ${gh?.error ?? "no GitHub client for this project, or the observer has not asked GitHub yet"}`);
    if (!lane) notObservable.push("GLM queue wait and round time: no GLM lane serves this project");
    return {
      observedAt: iso(this.now())!,
      messageDelivery: {
        source: "comms journal",
        confidence: "verified" as Confidence,
        messages: toAgents.length,
        /** submitted → read by the receiver's own runtime (its acknowledgment). */
        readLatency: percentiles(read),
        /** submitted → first correlated reply. */
        replyLatency: percentiles(replied),
        unreadNow: unread.length,
        oldestUnreadAt: unread[0]?.submittedAt ?? null,
      },
      recovery: {
        source: "observer incidents (opened and resolved at observer passes)",
        confidence: "inferred" as Confidence,
        resolutionGranularityMs: this.deps.intervalMs,
        ...percentiles(rec.map((r) => r.ms)),
        byRule,
        openNow: this.deps.book.list(project.id).open.length,
      },
      ciWait: gh?.value
        ? {
            source: `GitHub check runs of open PR heads, sampled every ${Math.round((this.deps.githubEveryMs ?? 600_000) / 60_000)} min since Commander started`,
            confidence: "inferred" as Confidence,
            ...percentiles(ci.filter((c) => c.doneAt !== null).map((c) => c.doneAt! - c.pendingAt)),
            pendingNow: ci.filter((c) => c.doneAt === null).length,
          }
        : null,
      glm: lane
        ? {
            source: "GLM lane files: request mtime → clone creation → .outcome mtime",
            confidence: "inferred" as Confidence,
            queueWait: percentiles(lane.rounds.filter((r) => r.requestedAt && r.startedAt).map((r) => Date.parse(r.startedAt!) - Date.parse(r.requestedAt!))),
            roundTime: percentiles(lane.rounds.filter((r) => r.startedAt && r.outcomeAt).map((r) => Date.parse(r.outcomeAt!) - Date.parse(r.startedAt!))),
            queuedNow: lane.rounds.filter((r) => r.state === "queued").length,
            capacity: glmCapacity(lane, snap?.tlActivityAt ?? null, this.now()),
          }
        : null,
      reviewWait: null,
      gateWait: null,
      notObservable,
    };
  }
}

/** Why an agent waits now and who can end that wait (null: not waiting, or not known). */
function waitOf(cls: PaneClass, unread: number, oldestWait: string | null): { reason: string | null; responsible: string | null } {
  switch (cls) {
    case "claude-permission":
      return { reason: "waiting on a permission prompt", responsible: "owner" };
    case "claude-dialog":
      return { reason: "a question or dialog is open", responsible: "owner" };
    case "claude-typing":
      return { reason: "text is in its input box (someone is typing, or a draft was left)", responsible: "owner" };
    case "shell":
      return { reason: "Claude Code is not running there (a shell)", responsible: "owner" };
    case "dead":
      return { reason: "its session is gone", responsible: "owner" };
    case "claude-idle":
      return unread ? { reason: oldestWait ?? "messages wait for delivery", responsible: "commander" } : { reason: null, responsible: null };
    default:
      return { reason: null, responsible: null };
  }
}

/** One coverage line per rule: "observed", "partial: ..." or "not observable: ...". */
export function coverageOf(results: RuleResult[]): Array<{ rule: string; note: string }> {
  return results.map((r) => ({ rule: r.rule, note: r.coverage ?? "observed" }));
}
