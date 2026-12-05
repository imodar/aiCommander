import { z } from "zod";

/*
 * Factory Control Tower: one read-only, project-level view of where delivery stands, built only from
 * evidence (GitHub, the project's planning files, the agents' own runtimes and lifecycle hooks, the GLM
 * lane's files, the observer's incidents). Every value says where it comes from, when it was observed
 * and how sure it is. A value nobody can observe is null and is shown as Unknown, never as zero.
 *
 * Confidence (observed.ts): verified = read from the system of record (GitHub API, a file the system
 * writes); reported = what an actor says about itself (a task file's status line, a TL status line, a
 * hook event); inferred = derived by Commander from several observations; unknown = no evidence.
 */

export type TowerConfidence = "verified" | "reported" | "inferred" | "unknown";

/** A value with its provenance. value null = unknown (never zero). */
export interface Sourced<T> {
  value: T | null;
  source: string;
  observedAt: string | null;
  confidence: TowerConfidence;
  note?: string;
}

/** LIVE: currently observed; STALE: the observation is no longer fresh; UNKNOWN: no evidence. */
export type TowerFreshness = "live" | "stale" | "unknown";

export interface TowerSection {
  /** When the source was last read successfully. */
  observedAt: string | null;
  freshness: TowerFreshness;
  /** Why the last read failed (no secrets, no raw responses). */
  error: string | null;
}

// ---- tasks ------------------------------------------------------------------------------------

export const TASK_BOARD_STATES = [
  "backlog",
  "spec-required",
  "ready",
  "assigned",
  "building",
  "review-pending",
  "reviewing",
  "changes-required",
  "ci-running",
  "integration-pending",
  "merge-ready",
  "blocked",
  "merged",
  "accepted",
  "unknown",
] as const;
export type TaskBoardState = (typeof TASK_BOARD_STATES)[number];

export interface TowerTask {
  id: string;
  title: string;
  /** Repository path of the task file (in the plan ref). */
  path: string;
  phase: string | null;
  module: string | null;
  workPackage: string | null;
  /** What the task file says (often stale: shown, never trusted alone). */
  declared: { status: string | null; comment: string | null };
  /** The board column, derived from the strongest evidence. */
  state: TaskBoardState;
  stateSource: string;
  stateConfidence: TowerConfidence;
  /** When Commander first observed the task in this state (null: before Commander watched). */
  stateSince: string | null;
  /** The task file and the evidence disagree (e.g. "todo" but its PR merged). */
  conflict: string | null;
  agent: string | null;
  lane: string | null;
  coder: string | null;
  branch: string | null;
  dependsOn: string[];
  /** Dependencies not merged or done yet (by the same evidence). */
  waitingOn: string[];
  blockReason: string | null;
  prs: number[];
  lastActivityAt: string | null;
}

// ---- pull requests ----------------------------------------------------------------------------

export type TowerPullState =
  | "draft"
  | "ci-running"
  | "ci-failed"
  | "changes-requested"
  | "review-pending"
  | "gate-failed"
  | "conflict"
  | "merge-blocked"
  | "merge-ready"
  | "merged"
  | "closed"
  | "unknown";

/** What an interval of a PR's life was spent on. Never "inactive" from missing commits alone. */
export type DurationCategory = "execution" | "waiting-review" | "waiting-author" | "waiting-merge" | "waiting-owner" | "unknown";

export interface TowerPullDuration {
  state: TowerPullState;
  category: DurationCategory;
  ms: number;
  /** The interval is still running. */
  open: boolean;
}

export interface TowerChecks {
  total: number;
  passed: number;
  failed: number;
  pending: number;
  failing: string[];
  running: string[];
}

export interface TowerPull {
  number: number;
  title: string;
  url: string;
  author: string;
  draft: boolean;
  headRef: string;
  headSha: string;
  baseRef: string;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  task: { id: string; via: "title" | "branch" } | null;
  phase: string | null;
  module: string | null;
  state: TowerPullState;
  stateSince: string | null;
  checks: TowerChecks | null;
  /** The project's merge gate (a commit status or check named in its settings), when there is one. */
  gate: { name: string; state: string; description: string | null } | null;
  reviews: { approved: string[]; changesRequested: string[]; commented: string[]; requested: string[] } | null;
  mergeable: boolean | null;
  mergeableState: string | null;
  labels: string[];
  blockers: string[];
  /** The builder named by its task (agent/coder), and a live round of the GLM lane on its branch. */
  builder: string | null;
  activity: { agent: string; state: string; at: string | null; source: string } | null;
  durations: TowerPullDuration[];
  /** Since when Commander has watched it: time before is unknown, not counted. */
  watchedSince: string | null;
  /** When the details (reviews, checks, mergeability) were last read. */
  detailAt: string | null;
}

// ---- agents and lanes -------------------------------------------------------------------------

export type TowerAgentActivity = "active" | "waiting" | "idle" | "down" | "unknown";

export interface TowerAgent {
  key: string;
  name: string;
  kind: "session" | "glm-round" | "service";
  role: string | null;
  parent: string | null;
  runtime: string;
  model: string | null;
  account: string | null;
  /** The observed state as the observer reports it (e.g. claude-busy, claude-idle, working, heartbeat-lost). */
  state: string;
  /** A fixed class of `state` for filters and colours. */
  activity: TowerAgentActivity;
  waitReason: string | null;
  task: string | null;
  branch: string | null;
  pr: number | null;
  startedAt: string | null;
  lastHeartbeatAt: string | null;
  lastActivityAt: string | null;
  /** From its lifecycle hooks (only where Commander's hooks are installed). */
  hooks: {
    lastEvent: string;
    lastEventAt: string;
    subagentsRunning: string[];
    subagentsDone: number;
    permissionWaiting: { since: string; for: string | null } | null;
    sessionStartedAt: string | null;
  } | null;
  unread: number | null;
  openRequests: number | null;
  communication: string | null;
  freshness: TowerFreshness;
}

export interface TowerCapacitySample {
  at: string;
  configured: number | null;
  occupied: number | null;
  queued: number | null;
  alive: boolean | null;
}

export interface TowerLane {
  name: string;
  configured: Sourced<number>;
  /** Slots that can take work now (configured, unless the lane is paused, capped or its heartbeat is lost). */
  available: Sourced<number>;
  occupied: number | null;
  /** Occupied slots with progress in the last 15 minutes (a commit or file change of the round). */
  productive: number | null;
  idle: number | null;
  queued: number | null;
  rateLimited: Sourced<number>;
  alive: boolean | null;
  heartbeatAt: string | null;
  idleReasons: string[];
  /** Ready work that could run on this lane now (task files with lane matching, evidence state ready). */
  readyEligible: number | null;
  utilization: {
    /** Minute samples recorded while Commander ran (gaps are unknown, not idle). */
    samples: TowerCapacitySample[];
    /** The interval samples are taken at (before thinning); a gap longer than ~2.5 intervals is unknown. */
    sampleEveryMs: number;
    /** samples are thinned to at most 288 points: each shown sample stands for this many minutes. */
    sampleStepMinutes: number;
    windowStart: string;
    windowEnd: string;
    windowHours: number;
    observedMinutes: number;
    slotMinutesUsed: number | null;
    slotMinutesIdle: number | null;
    /** Idle slot-minutes while ready work was waiting: avoidable loss, not theoretical capacity. */
    slotMinutesIdleWithWork: number | null;
  };
}

// ---- overview ---------------------------------------------------------------------------------

export interface TowerOverview {
  deadline: Sourced<string>;
  daysLeft: number | null;
  phase: Sourced<string>;
  modules: {
    total: Sourced<number>;
    accepted: Sourced<number>;
    partial: Sourced<number>;
    notStarted: Sourced<number>;
    /** Modules no task evidence links to: their state is unknown. */
    unknown: Sourced<number>;
  };
  /** byState holds every state (0 when none) whenever total is known; it is empty when total is null. */
  tasks: { total: number | null; byState: Partial<Record<TaskBoardState, number>>; conflicts: number };
  /** blocked: open PRs with at least one blocker (the same rule as TowerPull.blockers.length > 0). */
  pulls: { open: number | null; ciRunning: number | null; mergeReady: number | null; blocked: number | null };
  agents: { active: number | null; total: number | null; subagentsRunning: number | null };
  incidents: { open: number | null; needsOwner: number | null };
  forecast: {
    eta: string | null;
    perDay: number | null;
    remaining: number | null;
    basis: string;
    assumptions: string[];
  };
}

export interface TowerModule {
  code: string;
  name: string;
  layer: string | null;
  tasks: number;
  merged: number;
  open: number;
  state: "accepted" | "partial" | "not-started" | "unknown";
  source: string;
}

export interface TowerIncident {
  id: string;
  rule: string;
  title: string;
  severity: "high" | "normal";
  firstObservedAt: string;
  lastObservedAt: string;
  responsible: string;
  needsOwner: boolean;
  evidence: Array<{ source: string; value: string }>;
  action: string | null;
}

export interface TowerSnapshot {
  projectId: string;
  generatedAt: string;
  repo: string | null;
  planRef: string | null;
  sections: { github: TowerSection; planning: TowerSection; agents: TowerSection; lane: TowerSection; incidents: TowerSection };
  overview: TowerOverview;
  modules: TowerModule[];
  /** Open PRs, and those merged or closed in the last 7 days. */
  pulls: TowerPull[];
  agents: TowerAgent[];
  lane: TowerLane | null;
  incidents: TowerIncident[];
  notObservable: string[];
}

// ---- evidence ---------------------------------------------------------------------------------

export type EvidenceKind = "code-review" | "security-review" | "spec-review" | "architect-review" | "debate" | "handback" | "order" | "decision" | "briefing" | "report" | "other";

export interface EvidenceRef {
  path: string;
  kind: EvidenceKind;
  date: string | null;
  taskId: string | null;
  pr: number | null;
  sha: string | null;
  url: string;
}

export interface TowerTaskDetail {
  task: TowerTask;
  /** The task file's Markdown (untrusted: render sanitized). */
  body: string | null;
  url: string;
  pulls: TowerPull[];
  evidence: EvidenceRef[];
  laneRounds: Array<{ id: string; state: string; branch: string | null; startedAt: string | null; outcomeAt: string | null; outcome: string | null }>;
  history: Array<{ state: TaskBoardState; at: string; source: string }>;
}

export interface TowerPullDetail {
  pull: TowerPull;
  checks: Array<{ name: string; status: string; conclusion: string | null; url: string | null }>;
  reviews: Array<{ author: string; state: string; at: string | null; onHead: boolean }>;
  history: Array<{ state: TowerPullState; at: string }>;
  evidence: EvidenceRef[];
}

export interface TowerEvidenceFile {
  path: string;
  ref: string;
  url: string;
  /** Untrusted Markdown: render sanitized. */
  text: string;
  truncated: boolean;
  /** The machine-readable gate line, when the report carries one. */
  gateLine: { reviewed: string | null; pr: number | null; task: string | null; verdict: string | null; p0: number | null; p1: number | null } | null;
}

// ---- settings (owner) -------------------------------------------------------------------------

const RepoPath = z.string().min(1).max(200).regex(/^[A-Za-z0-9._\/-]+$/).refine((p) => !p.split("/").includes(".."), "no ..");
const GitRef = z.string().min(1).max(200).regex(/^[A-Za-z0-9._\/-]+$/).refine((r) => !r.includes(".."), "no ..");

export const TowerSettings = z.strictObject({
  /** The branch whose planning files are canonical (e.g. an integration branch); null = the default branch. */
  planRef: GitRef.nullable().default(null),
  /** Folders whose *.md files are tasks (one level of phase folders allowed: ".plan/*\/tasks"). */
  taskDirs: z.array(z.string().min(1).max(200).regex(/^[A-Za-z0-9._\/*-]+$/)).max(10).default([".plan/*/tasks"]),
  /** Folders scanned for evidence reports (reviews, handbacks, orders, decisions). */
  evidenceDirs: z.array(RepoPath).max(20).default([".doc/reviews", ".doc/proposals", ".doc/orders", ".doc/decisions", "docs/decisions", ".doc/briefings", ".doc/reports"]),
  /** A file listing the product modules, and the pattern of one entry (groups: code, layer, name). */
  modulesFile: RepoPath.nullable().default(null),
  /** Delivery deadline (ISO date), set by the owner; else read from the roadmap file when it states one. */
  deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
  roadmapFile: RepoPath.nullable().default(".plan/ROADMAP.md"),
  /** Commit statuses or check runs that are the project's merge gate. */
  gateNames: z.array(z.string().min(1).max(80)).max(10).default(["review-gate"]),
  /** Configured parallel slots of the GLM lane when the lane does not state them. */
  laneCapacity: z.number().int().min(0).max(1000).nullable().default(null),
});
export type TowerSettings = z.infer<typeof TowerSettings>;
