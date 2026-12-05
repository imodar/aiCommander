import type {
  EvidenceRef,
  Project,
  Sourced,
  TaskBoardState,
  TowerAgent,
  TowerCapacitySample,
  TowerConfidence,
  TowerEvidenceFile,
  TowerFreshness,
  TowerIncident,
  TowerLane,
  TowerModule,
  TowerPull,
  TowerPullDetail,
  TowerPullState,
  TowerSection,
  TowerSettings as TowerSettingsT,
  TowerSnapshot,
  TowerTask,
  TowerTaskDetail,
} from "@aicommander/contracts";
import { TASK_BOARD_STATES, TowerSettings, type TowerAgentActivity } from "@aicommander/contracts";
import type { FileStore } from "@aicommander/filestore";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { LaneView } from "../direct/glm-lane";
import type { GitHubClient } from "../github/client";
import { HttpError } from "../http/errors";
import {
  classifyEvidence,
  deriveTaskState,
  isDelivered,
  isTaskPath,
  parseDeadline,
  parseGateLine,
  parseModules,
  parseTask,
  type ParsedModule,
  type ParsedTask,
  type PullLite,
  taskFromBranch,
  taskFromTitle,
} from "./planning";
import { checkSummary, durations, pullState, reviewSummary, transition, type Transition } from "./pulls";

/*
 * The Factory Control Tower's collectors: ONE per project, however many browsers look. Each collector
 * reads its sources on its own cadence (fast while someone viewed the project in the last few minutes,
 * slow otherwise, so history keeps accruing), never overlaps itself, backs off when GitHub refuses, and
 * keeps what must survive a restart (PR and task state transitions, capacity samples, parsed task files
 * by blob sha) in the file store. Reads only: nothing here writes to GitHub, a container or a session.
 * Repository text is untrusted data (planning.ts parses it; the browser renders Markdown sanitized).
 */

export interface TowerAgentRow {
  key: string;
  kind: "session" | "glm-round" | "service";
  agentId: string | null;
  name: string;
  role: string | null;
  parent: string | null;
  runtime: string;
  model: string | null;
  account: string | null;
  task: string | null;
  branch: string | null;
  pr: { number: number } | null;
  startedAt: string | null;
  lastHeartbeatAt: string | null;
  lastActivityAt: string | null;
  state: string;
  waitReason: string | null;
  unread: number | null;
  openRequests: number | null;
  communication: string | null;
}

export interface TowerIncidentRow {
  id: string;
  rule: string;
  title: string;
  impact: string;
  responsibleActor: string;
  allowedNextAction: string;
  escalated: boolean;
  firstSeen: string;
  lastSeen: string;
  evidence: Array<{ source: string; value: string }>;
}

export interface TowerDeps {
  files: FileStore;
  github: (project: Project) => Promise<{ repo: string; client: GitHubClient | null } | null>;
  agents: (project: Project) => Promise<{ observedAt: string; freshness: string; agents: TowerAgentRow[] } | null>;
  lifecycle: (agentId: string) => {
    lastEvent: string;
    lastEventAt: string;
    subagentsRunning: string[];
    subagentsDone: number;
    waitingSince: string | null;
    waitingFor: string | null;
    sessionStartedAt: string | null;
    sessionEndedAt: string | null;
  } | null;
  lane: (projectId: string) => Promise<LaneView | null>;
  incidents: (projectId: string) => { open: TowerIncidentRow[]; evaluatedAt: string | null } | null;
  /** Owner-wide "something changed" (ids only). */
  changed: (projectId: string) => void;
  now?: () => number;
  /** Cadences (ms). */
  fastGithubMs?: number;
  slowGithubMs?: number;
  planningMs?: number;
  laneMs?: number;
  leaseMs?: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const hashOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);

// ---- persisted state (per project) -------------------------------------------------------------

const TransitionZ = z.strictObject({ state: z.string().max(40), at: z.string().max(40) });
const PullIndexZ = z.strictObject({
  number: z.number().int(),
  title: z.string().max(300),
  url: z.string().max(300),
  author: z.string().max(100),
  draft: z.boolean(),
  state: z.enum(["open", "closed"]),
  headRef: z.string().max(300),
  headSha: z.string().max(40),
  baseRef: z.string().max(300),
  createdAt: z.string().max(40),
  updatedAt: z.string().max(40),
  mergedAt: z.string().max(40).nullable(),
  closedAt: z.string().max(40).nullable(),
  labels: z.array(z.string().max(80)).max(20),
});
type PullIndex = z.infer<typeof PullIndexZ>;
const PullDetailZ = z.strictObject({
  key: z.string().max(80),
  at: z.string().max(40),
  mergeable: z.boolean().nullable(),
  mergeableState: z.string().max(40).nullable(),
  requested: z.array(z.string().max(100)).max(30),
  reviews: z.array(z.strictObject({ author: z.string().max(100), state: z.string().max(40), at: z.string().max(40).nullable(), commit: z.string().max(40).nullable() })).max(100),
  checks: z.array(z.strictObject({ name: z.string().max(200), status: z.string().max(40), conclusion: z.string().max(40).nullable(), url: z.string().max(400).nullable() })).max(150),
  checksAt: z.string().max(40).nullable(),
  descriptions: z.record(z.string().max(200), z.string().max(300)),
});
type PullDetail = z.infer<typeof PullDetailZ>;
const StateFileZ = z.strictObject({
  schemaVersion: z.literal(1),
  pulls: z.record(z.string(), PullIndexZ),
  details: z.record(z.string(), PullDetailZ),
  pullHistory: z.record(z.string(), z.strictObject({ watchedSince: z.string().max(40), transitions: z.array(TransitionZ).max(60) })),
  taskHistory: z.record(z.string(), z.array(z.strictObject({ state: z.string().max(40), at: z.string().max(40), source: z.string().max(300) })).max(20)),
  /** Branch sha → merged into the plan ref (once merged, stays merged for that sha). */
  branchMerged: z.record(z.string(), z.strictObject({ into: z.string().max(200), at: z.string().max(40) })),
  closedFetchedAt: z.string().max(40).nullable(),
});
type StateFile = z.infer<typeof StateFileZ>;
const emptyState = (): StateFile => ({ schemaVersion: 1, pulls: {}, details: {}, pullHistory: {}, taskHistory: {}, branchMerged: {}, closedFetchedAt: null });

const ParsedTaskZ = z.strictObject({
  id: z.string(),
  title: z.string(),
  path: z.string(),
  phase: z.string().nullable(),
  module: z.string().nullable(),
  workPackage: z.string().nullable(),
  status: z.string().nullable(),
  statusComment: z.string().nullable(),
  agent: z.string().nullable(),
  lane: z.string().nullable(),
  coder: z.string().nullable(),
  branch: z.string().nullable(),
  dependsOn: z.array(z.string()),
});
const TaskCacheZ = z.strictObject({ schemaVersion: z.literal(1), byBlob: z.record(z.string(), ParsedTaskZ.nullable()) });
const SamplesZ = z.strictObject({
  schemaVersion: z.literal(1),
  samples: z.array(z.strictObject({ at: z.string(), configured: z.number().nullable(), occupied: z.number().nullable(), queued: z.number().nullable(), alive: z.boolean().nullable(), readyEligible: z.number().nullable() })).max(1500),
});
type Sample = z.infer<typeof SamplesZ>["samples"][number];
const SettingsFileZ = z.strictObject({ schemaVersion: z.literal(1), settings: TowerSettings });

interface Planning {
  ref: string;
  commit: string;
  observedAt: string;
  tasks: ParsedTask[];
  modules: ParsedModule[];
  modulesSource: string | null;
  deadline: { value: string; source: string } | null;
  evidence: EvidenceRef[];
  truncated: boolean;
  missing: number;
  /** Task-branch refs (name → sha). */
  branches: Map<string, string>;
}

interface Section {
  at: number | null;
  error: string | null;
}

class ProjectCollector {
  state: StateFile = emptyState();
  loaded = false;
  planning: Planning | null = null;
  lane: LaneView | null = null;
  agents: { observedAt: string; freshness: string; agents: TowerAgentRow[] } | null = null;
  samples: Sample[] = [];
  sections = { github: { at: null, error: null } as Section, planning: { at: null, error: null } as Section, agents: { at: null, error: null } as Section, lane: { at: null, error: null } as Section };
  lastViewAt = 0;
  nextGithubAt = 0;
  nextPlanningAt = 0;
  nextLaneAt = 0;
  nextSampleAt = 0;
  githubBackoffUntil = 0;
  running = new Set<string>();
  lastHash = "";
  lastChangedAt = 0;
  dirty = false;
  timer: ReturnType<typeof setInterval> | null = null;
  firstPass: Promise<void> | null = null;
  derived?: Map<string, ReturnType<typeof deriveTaskState> & { waitingOn: string[]; prs: number[] }>;
  settings?: TowerSettingsT;
  /** Branch sha | plan commit pairs known not merged (rechecked when the plan ref moves). */
  notMerged?: Set<string>;
  constructor(readonly project: Project) {}
}

export class TowerService {
  private readonly collectors = new Map<string, ProjectCollector>();
  private readonly blobText = new Map<string, { text: string; truncated: boolean }>();
  private taskCache: z.infer<typeof TaskCacheZ> | null = null;
  private stopped = false;
  /** Counters for tests and the coverage note: how many source reads ran. */
  readonly stats = { githubPasses: 0, planningPasses: 0, lanePasses: 0 };

  constructor(private readonly deps: TowerDeps) {}

  private now() {
    return (this.deps.now ?? Date.now)();
  }
  private get leaseMs() {
    return this.deps.leaseMs ?? 3 * 60_000;
  }

  // ---- settings -------------------------------------------------------------------------------

  async settings(projectId: string): Promise<TowerSettingsT> {
    const f = await this.deps.files.readJson(["projects", projectId, "tower", "settings.json"], SettingsFileZ).catch(() => null);
    return f?.settings ?? TowerSettings.parse({});
  }

  async setSettings(project: Project, input: unknown): Promise<TowerSettingsT> {
    const settings = TowerSettings.parse(input);
    await this.deps.files.mutex.run(`tower:${project.id}`, () => this.deps.files.writeJson(["projects", project.id, "tower", "settings.json"], SettingsFileZ, { schemaVersion: 1, settings }));
    const c = this.collectors.get(project.id);
    if (c) {
      c.planning = null;
      c.nextPlanningAt = 0;
      c.nextGithubAt = 0;
    }
    this.deps.changed(project.id);
    return settings;
  }

  // ---- lifecycle ------------------------------------------------------------------------------

  /** Starts (or keeps) the one collector of a project; a view renews its lease. */
  private collector(project: Project, viewed: boolean): ProjectCollector {
    let c = this.collectors.get(project.id);
    if (!c) {
      c = new ProjectCollector(project);
      this.collectors.set(project.id, c);
      const cc = c;
      cc.firstPass = this.load(cc).then(() => this.tick(cc));
      if (!this.stopped) {
        cc.timer = setInterval(() => void this.tick(cc), 5_000);
        cc.timer.unref?.();
      }
    }
    if (viewed) {
      const wasIdle = this.now() - c.lastViewAt > this.leaseMs;
      c.lastViewAt = this.now();
      if (wasIdle) {
        // A viewer arrived: read soon rather than at the slow cadence.
        c.nextGithubAt = Math.min(c.nextGithubAt, this.now());
        c.nextLaneAt = 0;
      }
    }
    return c;
  }

  /** Watch a project in the background (slow cadence) without a viewer, so its history accrues. */
  watch(project: Project): void {
    this.collector(project, false);
  }

  /** How many collectors exist (one per project, never one per viewer). */
  collectorCount(): number {
    return this.collectors.size;
  }

  stop(): void {
    this.stopped = true;
    for (const c of this.collectors.values()) if (c.timer) clearInterval(c.timer);
  }

  private async load(c: ProjectCollector): Promise<void> {
    const pid = c.project.id;
    const s = await this.deps.files.readJson(["projects", pid, "tower", "state.json"], StateFileZ).catch(() => null);
    if (s) c.state = s;
    const day = (d: number) => iso(d).slice(0, 10);
    const now = this.now();
    for (const d of [day(now - 86_400_000), day(now)]) {
      const f = await this.deps.files.readJson(["projects", pid, "tower", `capacity-${d}.json`], SamplesZ).catch(() => null);
      if (f) c.samples.push(...f.samples);
    }
    if (!this.taskCache) this.taskCache = (await this.deps.files.readJson(["system", "tower", "task-cache.json"], TaskCacheZ).catch(() => null)) ?? { schemaVersion: 1, byBlob: {} };
    c.loaded = true;
  }

  private async persist(c: ProjectCollector): Promise<void> {
    if (!c.dirty) return;
    c.dirty = false;
    const pid = c.project.id;
    // Bound the history: only PRs seen in the last 30 days, at most 1500.
    const keep = Object.values(c.state.pulls)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 1500)
      .map((p) => String(p.number));
    const keepSet = new Set(keep);
    for (const k of Object.keys(c.state.pulls)) if (!keepSet.has(k)) delete c.state.pulls[k];
    for (const k of Object.keys(c.state.details)) if (!keepSet.has(k) || c.state.pulls[k]?.state === "closed") delete c.state.details[k];
    for (const k of Object.keys(c.state.pullHistory)) if (!keepSet.has(k)) delete c.state.pullHistory[k];
    await this.deps.files.mutex.run(`tower:${pid}`, () => this.deps.files.writeJson(["projects", pid, "tower", "state.json"], StateFileZ, c.state)).catch(() => (c.dirty = true));
  }

  private async tick(c: ProjectCollector): Promise<void> {
    if (!c.loaded || this.stopped) return;
    const now = this.now();
    const viewed = now - c.lastViewAt <= this.leaseMs;
    const jobs: Promise<void>[] = [];
    if (now >= c.nextPlanningAt) jobs.push(this.run(c, "planning", () => this.collectPlanning(c)).then(() => void (c.nextPlanningAt = this.now() + (viewed ? (this.deps.planningMs ?? 60_000) : 10 * 60_000))));
    if (now >= c.nextGithubAt && now >= c.githubBackoffUntil) jobs.push(this.run(c, "github", () => this.collectGithub(c)).then(() => void (c.nextGithubAt = this.now() + (viewed ? (this.deps.fastGithubMs ?? 20_000) : (this.deps.slowGithubMs ?? 5 * 60_000)))));
    if (now >= c.nextLaneAt) jobs.push(this.run(c, "lane", () => this.collectLane(c)).then(() => void (c.nextLaneAt = this.now() + (viewed ? (this.deps.laneMs ?? 10_000) : 60_000))));
    await Promise.all(jobs);
    if (this.now() >= c.nextSampleAt) {
      c.nextSampleAt = this.now() + 60_000;
      await this.sample(c);
    }
    this.deriveTasks(c);
    await this.persist(c);
    const h = this.changeHash(c);
    if (h !== c.lastHash) {
      c.lastHash = h;
      if (viewed) this.deps.changed(c.project.id);
    }
  }

  /** One read of one source at a time per project: overlapping ticks skip it. */
  private async run(c: ProjectCollector, name: string, fn: () => Promise<void>): Promise<void> {
    if (c.running.has(name)) return;
    c.running.add(name);
    try {
      await fn();
    } finally {
      c.running.delete(name);
    }
  }

  private changeHash(c: ProjectCollector): string {
    const open = Object.values(c.state.pulls).filter((p) => p.state === "open").map((p) => [p.number, p.headSha, p.updatedAt, this.pullStateOf(c, p).state]);
    const tasks = c.derived ? [...c.derived.entries()].map(([id, d]) => `${id}:${d.state}`) : [];
    const agents = (c.agents?.agents ?? []).map((a) => [a.key, a.state, a.lastActivityAt]);
    const hooks = (c.agents?.agents ?? []).map((a) => (a.agentId ? this.deps.lifecycle(a.agentId) : null)).map((l) => (l ? [l.lastEvent, l.subagentsRunning.length, l.subagentsDone] : null));
    const lane = c.lane ? c.lane.rounds.map((r) => [r.id, r.state]) : null;
    const inc = (this.deps.incidents(c.project.id)?.open ?? []).map((i) => i.id);
    return hashOf([open, tasks, agents, hooks, lane, inc, c.sections.github.error, c.sections.planning.error]);
  }

  // ---- GitHub --------------------------------------------------------------------------------

  private async gh(c: ProjectCollector) {
    return this.deps.github(c.project).catch(() => null);
  }

  private async collectGithub(c: ProjectCollector): Promise<void> {
    const r = await this.gh(c);
    if (!r?.client) {
      c.sections.github = { at: null, error: r ? "no GitHub account can read this repository (bind one under the project's GitHub settings)" : "no GitHub repository is bound to this project" };
      return;
    }
    const { repo, client } = r;
    const now = this.now();
    try {
      this.stats.githubPasses++;
      const open = await client.tower.pulls(repo, "open", 1);
      const more = open.length === 100 ? await client.tower.pulls(repo, "open", 2) : [];
      const openNums = new Set<number>();
      for (const raw of [...open, ...more]) {
        const p = this.indexPull(raw);
        if (!p) continue;
        openNums.add(p.number);
        const prev = c.state.pulls[String(p.number)];
        c.state.pulls[String(p.number)] = p;
        if (!prev || prev.updatedAt !== p.updatedAt || prev.headSha !== p.headSha) c.dirty = true;
      }
      // Closed history: once a day deep (5 pages), else the first page (what changed lately).
      const deep = !c.state.closedFetchedAt || now - Date.parse(c.state.closedFetchedAt) > 86_400_000;
      const pages = deep ? 5 : 1;
      for (let page = 1; page <= pages; page++) {
        const closed = await client.tower.pulls(repo, "closed", page);
        for (const raw of closed) {
          const p = this.indexPull(raw);
          if (!p) continue;
          const prev = c.state.pulls[String(p.number)];
          if (!prev || prev.updatedAt !== p.updatedAt || prev.state !== p.state) {
            c.state.pulls[String(p.number)] = p;
            c.dirty = true;
          }
        }
        if (closed.length < 100) break;
      }
      if (deep) {
        c.state.closedFetchedAt = iso(now);
        c.dirty = true;
      }
      // A PR that left the open list without showing up closed: read it once.
      for (const p of Object.values(c.state.pulls)) {
        if (p.state === "open" && !openNums.has(p.number)) {
          const raw = await client.tower.pull(repo, p.number).catch(() => null);
          const q = raw ? this.indexPull(raw) : null;
          if (q) c.state.pulls[String(q.number)] = q;
          else p.state = "closed";
          c.dirty = true;
        }
      }
      await this.collectPullDetails(c, repo, client);
      // Record each PR's state transitions (open and those that just closed).
      const at = iso(this.now());
      for (const p of Object.values(c.state.pulls)) {
        const key = String(p.number);
        const hist = c.state.pullHistory[key];
        if (p.state === "closed" && !hist) continue;
        const st = this.pullStateOf(c, p).state;
        const h = hist ?? { watchedSince: at, transitions: [] as Transition[] };
        const next = transition(h.transitions as Transition[], st, at);
        if (!hist || next !== h.transitions) {
          c.state.pullHistory[key] = { watchedSince: h.watchedSince, transitions: next };
          c.dirty = true;
        }
      }
      c.sections.github = { at: this.now(), error: null };
    } catch (e) {
      const err = e as HttpError;
      if (err instanceof HttpError && err.status === 503) c.githubBackoffUntil = this.now() + 5 * 60_000;
      c.sections.github = { at: c.sections.github.at, error: (err as Error).message.slice(0, 300) };
    }
  }

  private indexPull(raw: Record<string, unknown>): PullIndex | null {
    const n = Number(raw.number);
    if (!Number.isInteger(n) || n < 1) return null;
    const head = (raw.head ?? {}) as Record<string, unknown>;
    const base = (raw.base ?? {}) as Record<string, unknown>;
    const s = (v: unknown, max: number) => String(v ?? "").slice(0, max);
    const t = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
    return {
      number: n,
      title: s(raw.title, 300),
      url: s(raw.html_url, 300),
      author: s((raw.user as { login?: string } | null)?.login ?? "unknown", 100),
      draft: Boolean(raw.draft),
      state: raw.state === "closed" ? "closed" : "open",
      headRef: s(head.ref, 300),
      headSha: s(head.sha, 40),
      baseRef: s(base.ref, 300),
      createdAt: t(raw.created_at) ?? iso(0),
      updatedAt: t(raw.updated_at) ?? iso(0),
      mergedAt: t(raw.merged_at),
      closedAt: t(raw.closed_at),
      labels: (Array.isArray(raw.labels) ? (raw.labels as Array<{ name?: string }>) : []).map((l) => s(l.name, 80)).filter(Boolean).slice(0, 20),
    };
  }

  /** Reviews, mergeability and checks of open PRs: re-read only what changed (or still runs). */
  private async collectPullDetails(c: ProjectCollector, repo: string, client: GitHubClient): Promise<void> {
    const open = Object.values(c.state.pulls)
      .filter((p) => p.state === "open")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    let budget = 40;
    for (const p of open) {
      if (budget <= 0) break;
      const key = String(p.number);
      const d = c.state.details[key];
      const changed = !d || d.key !== `${p.updatedAt}|${p.headSha}`;
      const pendingChecks = d?.checks.some((x) => x.conclusion === null) ?? false;
      const mergeUnknown = d?.mergeable === null;
      const stale = !d || this.now() - Date.parse(d.at) > 10 * 60_000;
      if (!changed && !pendingChecks && !mergeUnknown && !stale) continue;
      budget--;
      try {
        const next: PullDetail = d ? { ...d } : { key: "", at: "", mergeable: null, mergeableState: null, requested: [], reviews: [], checks: [], checksAt: null, descriptions: {} };
        if (changed || mergeUnknown || stale) {
          const full = await client.tower.pull(repo, p.number);
          next.mergeable = typeof full.mergeable === "boolean" ? full.mergeable : null;
          next.mergeableState = typeof full.mergeable_state === "string" ? full.mergeable_state.slice(0, 40) : null;
          next.requested = (Array.isArray(full.requested_reviewers) ? (full.requested_reviewers as Array<{ login?: string }>) : []).map((u) => String(u.login ?? "")).filter(Boolean).slice(0, 30);
          const reviews = await client.tower.reviews(repo, p.number);
          next.reviews = reviews.slice(-100).map((r) => ({
            author: String((r.user as { login?: string } | null)?.login ?? "unknown").slice(0, 100),
            state: String(r.state ?? "").slice(0, 40),
            at: typeof r.submitted_at === "string" ? r.submitted_at : null,
            commit: typeof r.commit_id === "string" ? r.commit_id.slice(0, 40) : null,
          }));
        }
        if (/^[0-9a-f]{40}$/.test(p.headSha) && (changed || pendingChecks || stale || !next.checksAt)) {
          const ch = await client.tower.checks(repo, p.headSha);
          next.checks = ch.checks.slice(0, 150).map((x) => ({ name: x.name.slice(0, 200), status: x.status.slice(0, 40), conclusion: x.conclusion?.slice(0, 40) ?? null, url: x.url?.slice(0, 400) ?? null }));
          next.descriptions = Object.fromEntries(Object.entries(ch.descriptions).slice(0, 50).map(([k, v]) => [k.slice(0, 200), v]));
          next.checksAt = iso(this.now());
        }
        next.key = `${p.updatedAt}|${p.headSha}`;
        next.at = iso(this.now());
        c.state.details[key] = next;
        c.dirty = true;
      } catch (e) {
        if (e instanceof HttpError && e.status === 503) throw e;
        // One PR failing to read leaves its last details (marked by their time).
      }
    }
  }

  private gateNames(c: ProjectCollector): string[] {
    return c.settings?.gateNames ?? ["review-gate"];
  }

  private pullStateOf(c: ProjectCollector, p: PullIndex): { state: TowerPullState; blockers: string[]; checks: TowerPull["checks"]; gate: TowerPull["gate"]; reviews: TowerPull["reviews"] } {
    const d = c.state.details[String(p.number)];
    const gates = this.gateNames(c);
    const gateCheck = d?.checks.find((x) => gates.includes(x.name)) ?? null;
    const gate = gateCheck ? { name: gateCheck.name, state: gateCheck.conclusion ?? "pending", description: d?.descriptions[gateCheck.name] ?? null } : null;
    const checks = d && d.checksAt ? checkSummary(d.checks, gates) : null;
    const rs = d ? reviewSummary(d.reviews) : null;
    const reviews = rs && d ? { ...rs, requested: d.requested } : null;
    const s = pullState({
      state: p.state,
      merged: p.mergedAt !== null,
      draft: p.draft,
      checks,
      gate: gate ? { state: gate.state, description: gate.description } : null,
      reviews: rs,
      mergeableState: d?.mergeableState ?? null,
    });
    return { ...s, checks, gate, reviews };
  }

  // ---- planning ------------------------------------------------------------------------------

  private async collectPlanning(c: ProjectCollector): Promise<void> {
    c.settings = await this.settings(c.project.id);
    const r = await this.gh(c);
    if (!r?.client) {
      c.sections.planning = { at: null, error: r ? "no GitHub account can read this repository" : "no GitHub repository is bound to this project" };
      return;
    }
    const { repo, client } = r;
    try {
      this.stats.planningPasses++;
      const ref = c.settings.planRef ?? (await client.repo(repo)).defaultBranch;
      const commit = await client.tower.commit(repo, ref);
      if (!commit) throw new Error(`the plan ref ${ref} was not found`);
      if (c.planning && c.planning.commit === commit.sha && c.planning.ref === ref) {
        await this.collectBranches(c, repo, client);
        c.sections.planning = { at: this.now(), error: null };
        return;
      }
      const tree = await client.tower.tree(repo, commit.tree);
      const files = tree.entries.filter((e) => e.type === "blob");
      const taskFiles = files.filter((e) => isTaskPath(e.path, c.settings!.taskDirs)).slice(0, 3000);
      // Modules: the configured file, else the known module list file when the repository has one.
      const modPath = c.settings.modulesFile ?? (files.some((f) => f.path === "scripts/boundaries/modules.mjs") ? "scripts/boundaries/modules.mjs" : null);
      let modules: ParsedModule[] = [];
      const modEntry = modPath ? files.find((f) => f.path === modPath) : undefined;
      if (modEntry) modules = parseModules((await this.blob(client, repo, modEntry.sha)).text);
      const codes = new Set(modules.map((m) => m.code));
      const cache = this.taskCache!;
      const tasks: ParsedTask[] = [];
      let missing = 0;
      const queue = [...taskFiles];
      const fetchOne = async () => {
        for (let e = queue.shift(); e; e = queue.shift()) {
          const key = `${e.sha}:${e.path}`;
          let parsed = cache.byBlob[key];
          if (parsed === undefined) {
            const b = await this.blob(client, repo, e.sha).catch(() => null);
            if (!b) {
              missing++;
              continue;
            }
            parsed = parseTask(e.path, b.text, codes);
            cache.byBlob[key] = parsed;
          }
          if (parsed) tasks.push({ ...parsed, module: parsed.module ?? null });
        }
      };
      await Promise.all(Array.from({ length: 6 }, fetchOne));
      // Keep the cache to the files of this tree (bounded).
      const live = new Set(taskFiles.map((e) => `${e.sha}:${e.path}`));
      for (const k of Object.keys(cache.byBlob)) if (!live.has(k) && Object.keys(cache.byBlob).length > 4000) delete cache.byBlob[k];
      await this.deps.files.mutex.run("tower:task-cache", () => this.deps.files.writeJson(["system", "tower", "task-cache.json"], TaskCacheZ, cache)).catch(() => undefined);
      // Tasks with a module code only in their id.
      for (const t of tasks) if (!t.module && codes.size) t.module = (() => { for (const part of t.id.toLowerCase().split("-")) if (codes.has(part)) return part; return null; })();
      let deadline: Planning["deadline"] = c.settings.deadline ? { value: c.settings.deadline, source: "owner setting" } : null;
      if (!deadline && c.settings.roadmapFile) {
        const rm = files.find((f) => f.path === c.settings!.roadmapFile);
        const d = rm ? parseDeadline((await this.blob(client, repo, rm.sha)).text) : null;
        if (d) deadline = { value: d, source: `${c.settings.roadmapFile} (parsed)` };
      }
      const ids = new Set(tasks.map((t) => t.id));
      const evDirs = c.settings.evidenceDirs;
      const evidence = files
        .filter((f) => /\.md$/i.test(f.path) && evDirs.some((d) => f.path.startsWith(`${d}/`)))
        .slice(0, 8000)
        .map((f) => classifyEvidence(f.path, ids, repo, ref));
      c.planning = { ref, commit: commit.sha, observedAt: iso(this.now()), tasks: tasks.sort((a, b) => a.id.localeCompare(b.id)), modules, modulesSource: modEntry ? modPath : null, deadline, evidence, truncated: tree.truncated, missing, branches: c.planning?.branches ?? new Map() };
      await this.collectBranches(c, repo, client);
      c.sections.planning = { at: this.now(), error: tree.truncated ? "GitHub truncated the repository tree: some task or evidence files may be missing" : missing ? `${missing} task file(s) could not be read` : null };
    } catch (e) {
      if (e instanceof HttpError && e.status === 503) c.githubBackoffUntil = this.now() + 5 * 60_000;
      c.sections.planning = { at: c.sections.planning.at, error: (e as Error).message.slice(0, 300) };
    }
  }

  /** Task branches, and whether a branch without a PR is already merged into the plan ref (bounded per pass). */
  private async collectBranches(c: ProjectCollector, repo: string, client: GitHubClient): Promise<void> {
    if (!c.planning) return;
    const refs = await client.tower.branches(repo, "task/").catch(() => null);
    if (!refs) return;
    c.planning.branches = new Map(refs.map((r) => [r.name, r.sha]));
    const ids = new Set(c.planning.tasks.map((t) => t.id));
    const withPr = new Set(Object.values(c.state.pulls).map((p) => p.headRef));
    let budget = 15;
    for (const r of refs) {
      if (budget <= 0) break;
      if (withPr.has(r.name) || c.state.branchMerged[r.sha]) continue;
      if (!taskFromBranch(r.name, ids)) continue;
      const key = `${r.sha}|${c.planning.commit}`;
      if (c.notMerged?.has(key)) continue;
      budget--;
      const st = await client.tower.compare(repo, c.planning.ref, r.name).catch(() => null);
      if (st === "behind" || st === "identical") {
        c.state.branchMerged[r.sha] = { into: c.planning.ref, at: iso(this.now()) };
        c.dirty = true;
      } else if (st) {
        (c.notMerged ??= new Set()).add(key);
      }
    }
  }

  private async blob(client: GitHubClient, repo: string, sha: string): Promise<{ text: string; truncated: boolean }> {
    const hit = this.blobText.get(sha);
    if (hit) return hit;
    const b = await client.tower.blob(repo, sha);
    if (this.blobText.size > 400) this.blobText.clear();
    this.blobText.set(sha, b);
    return b;
  }

  // ---- lane, agents, capacity ----------------------------------------------------------------

  private async collectLane(c: ProjectCollector): Promise<void> {
    this.stats.lanePasses++;
    try {
      c.lane = await this.deps.lane(c.project.id);
      c.sections.lane = { at: this.now(), error: null };
    } catch (e) {
      c.sections.lane = { at: c.sections.lane.at, error: (e as Error).message.slice(0, 300) };
    }
    try {
      c.agents = await this.deps.agents(c.project);
      c.sections.agents = { at: this.now(), error: null };
    } catch (e) {
      c.sections.agents = { at: c.sections.agents.at, error: (e as Error).message.slice(0, 300) };
    }
  }

  private laneConfigured(c: ProjectCollector): { value: number | null; source: string; confidence: TowerConfidence } {
    if (c.lane?.parallel != null) return { value: c.lane.parallel, source: "the GLM lane's own settings (parallel)", confidence: "verified" };
    if (c.settings?.laneCapacity != null) return { value: c.settings.laneCapacity, source: "owner setting (laneCapacity)", confidence: "reported" };
    return { value: null, source: "the lane states no parallel limit and no owner setting gives one", confidence: "unknown" };
  }

  private async sample(c: ProjectCollector): Promise<void> {
    if (!c.lane && !c.sections.lane.at) return;
    const lane = c.lane;
    const s: Sample = {
      at: iso(this.now()),
      configured: this.laneConfigured(c).value,
      occupied: lane ? lane.rounds.filter((r) => r.state === "working").length : null,
      queued: lane ? lane.rounds.filter((r) => r.state === "queued").length : null,
      alive: lane ? lane.alive : null,
      readyEligible: this.readyEligible(c),
    };
    c.samples.push(s);
    const cutoff = this.now() - 48 * 3_600_000;
    c.samples = c.samples.filter((x) => Date.parse(x.at) >= cutoff);
    const day = s.at.slice(0, 10);
    const today = c.samples.filter((x) => x.at.startsWith(day)).slice(-1500);
    await this.deps.files.mutex.run(`tower:${c.project.id}:cap`, () => this.deps.files.writeJson(["projects", c.project.id, "tower", `capacity-${day}.json`], SamplesZ, { schemaVersion: 1, samples: today })).catch(() => undefined);
  }

  private readyEligible(c: ProjectCollector): number | null {
    if (!c.derived || !c.planning) return null;
    return c.planning.tasks.filter((t) => (t.lane === "glm" || t.coder === "glm") && c.derived!.get(t.id)?.state === "ready").length;
  }

  // ---- derivation ----------------------------------------------------------------------------

  private deriveTasks(c: ProjectCollector): void {
    if (!c.planning) return;
    const ids = new Set(c.planning.tasks.map((t) => t.id));
    const pullsByTask = new Map<string, PullLite[]>();
    for (const p of Object.values(c.state.pulls)) {
      const id = this.taskOfPull(p, ids);
      if (!id) continue;
      const st = this.pullStateOf(c, p);
      const list = pullsByTask.get(id.id) ?? [];
      list.push({ number: p.number, state: st.state, mergedAt: p.mergedAt, baseRef: p.baseRef, blockers: st.blockers, gateDescription: st.gate?.state === "failure" ? st.gate.description : null });
      pullsByTask.set(id.id, list);
    }
    const branchesByTask = new Map<string, string[]>();
    for (const [name, sha] of c.planning.branches) {
      const id = taskFromBranch(name, ids);
      if (!id) continue;
      branchesByTask.set(id, [...(branchesByTask.get(id) ?? []), sha]);
    }
    const roundsByTask = new Map<string, Array<{ id: string; state: "queued" | "working" | "answered"; branch: string | null; outcome: string | null }>>();
    for (const r of c.lane?.rounds ?? []) {
      const id = (r.branch ? taskFromBranch(r.branch, ids) : null) ?? [...ids].find((x) => r.id === x || r.id.startsWith(`${x}-r`)) ?? null;
      if (!id) continue;
      roundsByTask.set(id, [...(roundsByTask.get(id) ?? []), { id: r.id, state: r.state, branch: r.branch, outcome: r.outcome }]);
    }
    // Two passes: first without dependencies (to know what is delivered), then with them.
    const first = new Map<string, TaskBoardState>();
    const evOf = (t: ParsedTask, depsWaiting: string[]) => {
      const shas = branchesByTask.get(t.id) ?? [];
      const mergedInto = shas.map((s) => c.state.branchMerged[s]).find(Boolean) ?? null;
      return { pulls: pullsByTask.get(t.id) ?? [], branchMerged: mergedInto ? { into: mergedInto.into } : null, branchPushed: shas.length > 0, rounds: roundsByTask.get(t.id) ?? [], depsWaiting };
    };
    for (const t of c.planning.tasks) first.set(t.id, deriveTaskState(t, evOf(t, [])).state);
    const derived = new Map<string, ReturnType<typeof deriveTaskState> & { waitingOn: string[]; prs: number[] }>();
    const at = iso(this.now());
    for (const t of c.planning.tasks) {
      const waitingOn = t.dependsOn.filter((d) => !isDelivered(first.get(d) ?? "unknown"));
      const d = deriveTaskState(t, evOf(t, waitingOn));
      derived.set(t.id, { ...d, waitingOn, prs: (pullsByTask.get(t.id) ?? []).map((p) => p.number).sort((a, b) => b - a) });
      const hist = c.state.taskHistory[t.id] ?? [];
      if (hist.at(-1)?.state !== d.state) {
        const next = [...hist, { state: d.state, at, source: (hist.length ? d.source : `first observed: ${d.source}`).slice(0, 300) }];
        c.state.taskHistory[t.id] = next.slice(-20);
        c.dirty = true;
      }
    }
    c.derived = derived;
  }

  private taskOfPull(p: PullIndex, ids: Set<string>): { id: string; via: "title" | "branch" } | null {
    const t = taskFromTitle(p.title);
    if (t && ids.has(t)) return { id: t, via: "title" };
    const b = taskFromBranch(p.headRef, ids);
    if (b) return { id: b, via: "branch" };
    return t ? { id: t, via: "title" } : null;
  }

  // ---- views ---------------------------------------------------------------------------------

  private section(s: Section, freshMs: number): TowerSection {
    const freshness: TowerFreshness = s.at === null ? "unknown" : this.now() - s.at <= freshMs ? "live" : "stale";
    return { observedAt: s.at === null ? null : iso(s.at), freshness, error: s.error };
  }

  /** Waits for the first pass of a new collector (bounded), so a first view is not empty. */
  private async ready(project: Project): Promise<ProjectCollector> {
    const c = this.collector(project, true);
    if (c.firstPass) await Promise.race([c.firstPass, new Promise((r) => setTimeout(r, 8_000).unref?.())]);
    return c;
  }

  async snapshot(project: Project): Promise<TowerSnapshot> {
    const c = await this.ready(project);
    const r = await this.gh(c);
    const now = this.now();
    const viewedFast = 3 * (this.deps.fastGithubMs ?? 20_000) + 30_000;
    const tasks = this.taskRows(c);
    const ids = new Set(c.planning?.tasks.map((t) => t.id) ?? []);
    const taskById = new Map(c.planning?.tasks.map((t) => [t.id, t]) ?? []);
    const week = now - 7 * 86_400_000;
    const pulls = Object.values(c.state.pulls)
      .filter((p) => p.state === "open" || Date.parse(p.closedAt ?? p.updatedAt) >= week)
      .sort((a, b) => (a.state === b.state ? b.updatedAt.localeCompare(a.updatedAt) : a.state === "open" ? -1 : 1))
      .slice(0, 300)
      .map((p) => this.pullRow(c, p, ids, taskById));
    const agents = this.agentRows(c);
    const lane = this.laneView(c);
    const inc = this.deps.incidents(project.id);
    const incidents: TowerIncident[] = (inc?.open ?? []).map((i) => ({
      id: i.id,
      rule: i.rule,
      title: i.title,
      severity: i.escalated || i.allowedNextAction === "owner_decision" ? "high" : "normal",
      firstObservedAt: i.firstSeen,
      lastObservedAt: i.lastSeen,
      responsible: i.responsibleActor,
      needsOwner: i.allowedNextAction === "owner_decision" || i.escalated,
      evidence: i.evidence.slice(0, 10).map((e) => ({ source: e.source, value: e.value })),
      action: i.impact || null,
    }));
    const modules = this.moduleRows(c);
    const sections = {
      github: this.section(c.sections.github, viewedFast),
      planning: this.section(c.sections.planning, 3 * 60_000 + (this.deps.planningMs ?? 60_000)),
      agents: this.section(c.sections.agents, 90_000),
      lane: this.section(c.sections.lane, 90_000),
      incidents: { observedAt: inc?.evaluatedAt ?? null, freshness: (inc?.evaluatedAt ? (now - Date.parse(inc.evaluatedAt) <= 5 * 60_000 ? "live" : "stale") : "unknown") as TowerFreshness, error: inc ? null : "the observer is not running on this server" },
    };
    const notObservable = [
      "acceptance of a module or task: no acceptance record is read yet, so nothing is counted as accepted",
      "a reviewer actively reviewing (vs. waiting): only review submissions are visible",
      "model of a Claude Code session: the runtime does not report it",
      "rate limits of the lanes' accounts: no lane reports them",
      "time before Commander started watching a PR or task: not counted",
    ];
    if (c.sections.github.error) notObservable.push(`GitHub: ${c.sections.github.error}`);
    if (c.planning?.missing) notObservable.push(`${c.planning.missing} task file(s) could not be read`);
    return {
      projectId: project.id,
      generatedAt: iso(now),
      repo: r?.repo ?? null,
      planRef: c.planning?.ref ?? null,
      sections,
      overview: this.overview(c, tasks, pulls, agents, incidents, modules),
      modules,
      pulls,
      agents,
      lane,
      incidents,
      notObservable,
    };
  }

  private taskRows(c: ProjectCollector): TowerTask[] {
    if (!c.planning || !c.derived) return [];
    return c.planning.tasks.map((t) => {
      const d = c.derived!.get(t.id)!;
      const hist = c.state.taskHistory[t.id] ?? [];
      const cur = hist.at(-1);
      const firstObserved = hist.length === 1 && cur?.source.startsWith("first observed");
      const lastPull = d.prs.map((n) => c.state.pulls[String(n)]).filter(Boolean).sort((a, b) => b!.updatedAt.localeCompare(a!.updatedAt))[0];
      return {
        id: t.id,
        title: t.title,
        path: t.path,
        phase: t.phase,
        module: t.module,
        workPackage: t.workPackage,
        declared: { status: t.status, comment: t.statusComment },
        state: d.state,
        stateSource: d.source,
        stateConfidence: d.confidence,
        stateSince: cur && !firstObserved ? cur.at : null,
        conflict: d.conflict,
        agent: t.agent,
        lane: t.lane,
        coder: t.coder,
        branch: t.branch ?? (c.planning!.branches.has(`task/${t.id}`) ? `task/${t.id}` : null),
        dependsOn: t.dependsOn,
        waitingOn: d.waitingOn,
        blockReason: d.blockReason,
        prs: d.prs,
        lastActivityAt: lastPull?.updatedAt ?? null,
      };
    });
  }

  private pullRow(c: ProjectCollector, p: PullIndex, ids: Set<string>, taskById: Map<string, ParsedTask>): TowerPull {
    const st = this.pullStateOf(c, p);
    const task = this.taskOfPull(p, ids);
    const t = task ? taskById.get(task.id) : undefined;
    const hist = c.state.pullHistory[String(p.number)];
    const d = c.state.details[String(p.number)];
    const round = c.lane?.rounds.find((r) => r.branch === p.headRef && r.state !== "answered");
    const hist2 = c.state.pullHistory[String(p.number)]?.transitions ?? [];
    return {
      number: p.number,
      title: p.title,
      url: p.url,
      author: p.author,
      draft: p.draft,
      headRef: p.headRef,
      headSha: p.headSha,
      baseRef: p.baseRef,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      mergedAt: p.mergedAt,
      closedAt: p.closedAt,
      task,
      phase: t?.phase ?? null,
      module: t?.module ?? null,
      state: st.state,
      stateSince: hist2.length > 1 ? hist2.at(-1)!.at : null,
      checks: st.checks,
      gate: st.gate,
      reviews: st.reviews,
      mergeable: d?.mergeable ?? null,
      mergeableState: d?.mergeableState ?? null,
      labels: p.labels,
      blockers: st.blockers,
      builder: t ? (t.coder ?? t.agent) : null,
      activity: round ? { agent: `GLM round ${round.id}`, state: round.state, at: round.updatedAt ?? round.startedAt, source: "GLM lane files" } : null,
      durations: hist ? durations(hist.transitions as Transition[], this.now()) : [],
      watchedSince: hist?.watchedSince ?? null,
      detailAt: d?.at ?? null,
    };
  }

  private agentRows(c: ProjectCollector): TowerAgent[] {
    const fresh = (at: string | null): TowerFreshness => (at === null ? "unknown" : this.now() - Date.parse(at) <= 5 * 60_000 ? "live" : "stale");
    return (c.agents?.agents ?? []).map((a) => {
      const l = a.agentId ? this.deps.lifecycle(a.agentId) : null;
      // Subagents a session reported running, but whose session ended or went silent for an hour: not counted as running.
      const silent = l ? this.now() - Date.parse(l.lastEventAt) > 3_600_000 || l.sessionEndedAt !== null : true;
      return {
        key: a.key,
        name: a.name,
        kind: a.kind,
        role: a.role,
        parent: a.parent,
        runtime: a.runtime,
        model: a.model,
        account: a.account,
        state: a.state,
        activity: activityOf(a.state),
        waitReason: a.waitReason,
        task: a.task,
        branch: a.branch,
        pr: a.pr?.number ?? null,
        startedAt: a.startedAt,
        lastHeartbeatAt: a.lastHeartbeatAt,
        lastActivityAt: [a.lastActivityAt, l?.lastEventAt ?? null].filter((x): x is string => !!x).sort().at(-1) ?? null,
        hooks: l
          ? {
              lastEvent: l.lastEvent,
              lastEventAt: l.lastEventAt,
              subagentsRunning: silent ? [] : l.subagentsRunning.slice(0, 50),
              subagentsDone: l.subagentsDone,
              permissionWaiting: l.waitingSince ? { since: l.waitingSince, for: l.waitingFor } : null,
              sessionStartedAt: l.sessionStartedAt,
            }
          : null,
        unread: a.unread,
        openRequests: a.openRequests,
        communication: a.communication,
        freshness: fresh(a.lastHeartbeatAt ?? a.lastActivityAt),
      };
    });
  }

  private laneView(c: ProjectCollector): TowerLane | null {
    const lane = c.lane;
    if (!lane) return null;
    const at = c.sections.lane.at ? iso(c.sections.lane.at) : null;
    const cfg = this.laneConfigured(c);
    const working = lane.rounds.filter((r) => r.state === "working");
    const occupied = working.length;
    const productive = working.filter((r) => r.updatedAt && this.now() - Date.parse(r.updatedAt) <= 15 * 60_000).length;
    const capped = lane.dailyCap !== null && lane.startedToday >= lane.dailyCap;
    const unavailable = lane.paused ? `paused: ${lane.paused}` : lane.alive === false ? "heartbeat lost" : capped ? `daily cap reached (${lane.startedToday}/${lane.dailyCap})` : null;
    const reasons: string[] = [];
    const idle = cfg.value !== null ? Math.max(0, cfg.value - occupied) : null;
    const queued = lane.rounds.filter((r) => r.state === "queued").length;
    const ready = this.readyEligible(c);
    if (idle) {
      if (unavailable) reasons.push(unavailable);
      else if (queued) reasons.push(`${queued} request(s) wait but are not started yet`);
      else if (ready) reasons.push(`${ready} ready task(s) for this lane were not sent to it`);
      else reasons.push("no request was sent to the lane");
    }
    // Utilization over the last 24 h of samples (1 sample ≈ 1 minute; gaps are unknown, not idle).
    const since = this.now() - 24 * 3_600_000;
    const samples = c.samples.filter((s) => Date.parse(s.at) >= since);
    const usable = samples.filter((s) => s.configured !== null && s.occupied !== null);
    const used = usable.reduce((n, s) => n + s.occupied!, 0);
    const idleM = usable.reduce((n, s) => n + Math.max(0, s.configured! - s.occupied!), 0);
    const idleWithWork = usable.reduce((n, s) => n + ((s.readyEligible ?? 0) > 0 || (s.queued ?? 0) > 0 ? Math.min(Math.max(0, s.configured! - s.occupied!), Math.max(s.readyEligible ?? 0, s.queued ?? 0)) : 0), 0);
    const step = Math.max(1, Math.floor(samples.length / 288));
    const src = (v: number | null, source: string, confidence: TowerConfidence, note?: string): Sourced<number> => ({ value: v, source, observedAt: at, confidence, ...(note ? { note } : {}) });
    return {
      name: lane.name || "GLM coder lane",
      configured: src(cfg.value, cfg.source, cfg.confidence),
      available: src(unavailable ? 0 : cfg.value, unavailable ? `the lane cannot take work: ${unavailable}` : cfg.value === null ? "configured capacity unknown" : "configured slots; the lane is alive, not paused and under its daily cap", unavailable || cfg.value !== null ? "inferred" : "unknown"),
      occupied,
      productive,
      idle,
      queued,
      rateLimited: src(null, "the lane does not report rate limits", "unknown"),
      alive: lane.alive,
      heartbeatAt: lane.heartbeatAt,
      idleReasons: reasons,
      readyEligible: ready,
      utilization: {
        samples: samples.filter((_, i) => i % step === 0).map((s): TowerCapacitySample => ({ at: s.at, configured: s.configured, occupied: s.occupied, queued: s.queued, alive: s.alive })),
        sampleEveryMs: 60_000,
        sampleStepMinutes: step,
        windowStart: iso(since),
        windowEnd: iso(this.now()),
        windowHours: 24,
        observedMinutes: samples.length,
        slotMinutesUsed: usable.length ? used : null,
        slotMinutesIdle: usable.length ? idleM : null,
        slotMinutesIdleWithWork: usable.length ? idleWithWork : null,
      },
    };
  }

  private moduleRows(c: ProjectCollector): TowerModule[] {
    if (!c.planning?.modules.length || !c.derived) return [];
    const src = c.planning.modulesSource ?? "modules file";
    return c.planning.modules.map((m) => {
      const tasks = c.planning!.tasks.filter((t) => t.module === m.code);
      const merged = tasks.filter((t) => isDelivered(c.derived!.get(t.id)!.state)).length;
      const open = tasks.filter((t) => (c.derived!.get(t.id)!.prs.length && !isDelivered(c.derived!.get(t.id)!.state))).length;
      const state: TowerModule["state"] = tasks.length === 0 ? "unknown" : merged > 0 ? "partial" : "not-started";
      return { code: m.code, name: m.name, layer: m.layer, tasks: tasks.length, merged, open, state, source: tasks.length ? `${merged} of ${tasks.length} linked task(s) merged (task files' module or id; ${src})` : `no task links to it (${src})` };
    });
  }

  private overview(c: ProjectCollector, tasks: TowerTask[], pulls: TowerPull[], agents: TowerAgent[], incidents: TowerIncident[], modules: TowerModule[]): TowerSnapshot["overview"] {
    const now = this.now();
    const planAt = c.planning?.observedAt ?? null;
    const ghAt = c.sections.github.at ? iso(c.sections.github.at) : null;
    const byState: Partial<Record<TaskBoardState, number>> = c.planning ? Object.fromEntries(TASK_BOARD_STATES.map((k) => [k, 0])) : {};
    for (const t of tasks) byState[t.state] = (byState[t.state] ?? 0) + 1;
    const open = pulls.filter((p) => p.mergedAt === null && p.closedAt === null);
    const hasGh = c.sections.github.at !== null;
    const modsKnown = modules.length > 0;
    const modSrc = c.planning?.modulesSource ?? "no modules file";
    const count = (st: TowerModule["state"]) => modules.filter((m) => m.state === st).length;
    // Phase: the phase folder with the most tasks in flight (inferred).
    const inflight = tasks.filter((t) => !["backlog", "merged", "accepted", "unknown", "spec-required"].includes(t.state));
    const phaseCount = new Map<string, number>();
    for (const t of inflight) if (t.phase) phaseCount.set(t.phase, (phaseCount.get(t.phase) ?? 0) + 1);
    const phase = [...phaseCount].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    // Throughput: task PRs merged in the last 14 days (verified merge times).
    const ids = new Set(tasks.map((t) => t.id));
    const mergedTimes = Object.values(c.state.pulls)
      .filter((p) => p.mergedAt && this.taskOfPull(p, ids))
      .map((p) => Date.parse(p.mergedAt!))
      .filter((t) => t >= now - 14 * 86_400_000);
    const remaining = tasks.length ? tasks.filter((t) => !isDelivered(t.state)).length : null;
    const perDay = mergedTimes.length >= 3 ? mergedTimes.length / 14 : null;
    const eta = perDay && remaining !== null ? iso(now + (remaining / perDay) * 86_400_000).slice(0, 10) : null;
    const deadline = c.planning?.deadline ?? null;
    const active = agents.filter((a) => a.activity === "active").length;
    const subRunning = agents.reduce((n, a) => n + (a.hooks?.subagentsRunning.length ?? 0), 0);
    const anyHooks = agents.some((a) => a.hooks);
    return {
      deadline: { value: deadline?.value ?? null, source: deadline?.source ?? "no deadline: set one in the Control Tower settings, or state it in the roadmap file", observedAt: planAt, confidence: deadline ? "reported" : "unknown" },
      daysLeft: deadline ? Math.ceil((Date.parse(`${deadline.value}T23:59:59Z`) - now) / 86_400_000) : null,
      phase: { value: phase, source: phase ? `the phase folder with the most tasks in flight (${phaseCount.get(phase)})` : "no task in flight", observedAt: planAt, confidence: phase ? "inferred" : "unknown" },
      modules: {
        total: { value: modsKnown ? modules.length : null, source: modSrc, observedAt: planAt, confidence: modsKnown ? "verified" : "unknown" },
        accepted: { value: null, source: "no acceptance record source is configured: nothing is counted as accepted", observedAt: null, confidence: "unknown" },
        partial: { value: modsKnown ? count("partial") : null, source: "modules with at least one linked task merged", observedAt: planAt, confidence: modsKnown ? "inferred" : "unknown" },
        notStarted: { value: modsKnown ? count("not-started") : null, source: "modules whose linked tasks have none merged", observedAt: planAt, confidence: modsKnown ? "inferred" : "unknown" },
        unknown: { value: modsKnown ? count("unknown") : null, source: "modules no task file links to (by module field or id)", observedAt: planAt, confidence: modsKnown ? "inferred" : "unknown" },
      },
      tasks: { total: c.planning ? tasks.length : null, byState, conflicts: tasks.filter((t) => t.conflict).length },
      pulls: {
        open: hasGh ? open.length : null,
        ciRunning: hasGh ? open.filter((p) => p.state === "ci-running").length : null,
        mergeReady: hasGh ? open.filter((p) => p.state === "merge-ready").length : null,
        blocked: hasGh ? open.filter((p) => p.blockers.length > 0).length : null,
      },
      agents: { active: c.agents ? active : null, total: c.agents ? agents.length : null, subagentsRunning: anyHooks ? subRunning : null },
      incidents: { open: c.sections ? incidents.length : null, needsOwner: incidents.filter((i) => i.needsOwner).length },
      forecast: {
        eta,
        perDay: perDay === null ? null : Math.round(perDay * 100) / 100,
        remaining,
        basis: perDay ? `${mergedTimes.length} task PRs merged in the last 14 days (GitHub merge times${ghAt ? `, read ${ghAt}` : ""})` : "fewer than 3 task PRs merged in the last 14 days: no forecast",
        assumptions: [
          "every remaining task takes one merged PR, at the average rate of the last 14 days",
          "tasks merged by branch (without a PR) are delivered but not counted in the rate",
          "the task list is the plan ref's task files; tasks not written yet are not counted",
          "no change in capacity, scope or review policy",
        ],
      },
    };
  }

  async tasks(project: Project): Promise<{ observedAt: string | null; planRef: string | null; tasks: TowerTask[] }> {
    const c = await this.ready(project);
    return { observedAt: c.planning?.observedAt ?? null, planRef: c.planning?.ref ?? null, tasks: this.taskRows(c) };
  }

  async task(project: Project, id: string): Promise<TowerTaskDetail> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id)) throw new HttpError(400, "invalid_input", "invalid task id");
    const c = await this.ready(project);
    const row = this.taskRows(c).find((t) => t.id === id);
    const parsed = c.planning?.tasks.find((t) => t.id === id);
    if (!row || !parsed || !c.planning) throw new HttpError(404, "not_found", "no such task in the plan ref");
    const r = await this.gh(c);
    let body: string | null = null;
    if (r?.client) {
      const entry = await this.fileSha(c, r.client, r.repo, parsed.path);
      if (entry) body = (await this.blob(r.client, r.repo, entry).catch(() => null))?.text ?? null;
    }
    const ids = new Set(c.planning.tasks.map((t) => t.id));
    const taskById = new Map(c.planning.tasks.map((t) => [t.id, t]));
    const pulls = row.prs.map((n) => c.state.pulls[String(n)]).filter((p): p is PullIndex => !!p).map((p) => this.pullRow(c, p, ids, taskById));
    return {
      task: row,
      body,
      url: `https://github.com/${r?.repo ?? ""}/blob/${c.planning.ref}/${parsed.path}`,
      pulls,
      evidence: c.planning.evidence.filter((e) => e.taskId === id || (e.pr !== null && row.prs.includes(e.pr))).sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")).slice(0, 200),
      laneRounds: (c.lane?.rounds ?? [])
        .filter((x) => (x.branch && taskFromBranch(x.branch, ids) === id) || x.id === id || x.id.startsWith(`${id}-r`))
        .map((x) => ({ id: x.id, state: x.state, branch: x.branch, startedAt: x.startedAt, outcomeAt: x.outcomeAt, outcome: x.outcome })),
      history: (c.state.taskHistory[id] ?? []).map((h) => ({ state: h.state as TaskBoardState, at: h.at, source: h.source })),
    };
  }

  /** The blob sha of a file in the plan ref's tree (from the evidence index or a fresh tree read). */
  private treeShas = new Map<string, { commit: string; shas: Map<string, string> }>();
  private async fileSha(c: ProjectCollector, client: GitHubClient, repo: string, path: string): Promise<string | null> {
    if (!c.planning) return null;
    let t = this.treeShas.get(c.project.id);
    if (!t || t.commit !== c.planning.commit) {
      const commit = await client.tower.commit(repo, c.planning.commit);
      if (!commit) return null;
      const tree = await client.tower.tree(repo, commit.tree);
      t = { commit: c.planning.commit, shas: new Map(tree.entries.filter((e) => e.type === "blob").map((e) => [e.path, e.sha])) };
      this.treeShas.set(c.project.id, t);
    }
    return t.shas.get(path) ?? null;
  }

  async pull(project: Project, n: number): Promise<TowerPullDetail> {
    const c = await this.ready(project);
    const p = c.state.pulls[String(n)];
    if (!p) throw new HttpError(404, "not_found", "no such pull request in the tower's index (open, or closed recently)");
    const ids = new Set(c.planning?.tasks.map((t) => t.id) ?? []);
    const taskById = new Map(c.planning?.tasks.map((t) => [t.id, t]) ?? []);
    const d = c.state.details[String(n)];
    return {
      pull: this.pullRow(c, p, ids, taskById),
      checks: (d?.checks ?? []).map((x) => ({ name: x.name, status: x.status, conclusion: x.conclusion, url: x.url })),
      reviews: (d?.reviews ?? []).map((x) => ({ author: x.author, state: x.state, at: x.at, onHead: x.commit === p.headSha })),
      history: (c.state.pullHistory[String(n)]?.transitions ?? []).map((h) => ({ state: h.state as TowerPullState, at: h.at })),
      evidence: (c.planning?.evidence ?? []).filter((e) => e.pr === n).slice(0, 100),
    };
  }

  /** One evidence report or task file of the plan ref: only files the index lists (no arbitrary path). */
  async evidence(project: Project, path: string): Promise<TowerEvidenceFile> {
    if (typeof path !== "string" || path.length > 300 || path.includes("..") || !/^[A-Za-z0-9._\/ -]+$/.test(path)) throw new HttpError(400, "invalid_input", "invalid path");
    const c = await this.ready(project);
    if (!c.planning) throw new HttpError(409, "conflict", "the plan has not been read yet");
    const known = c.planning.evidence.some((e) => e.path === path) || c.planning.tasks.some((t) => t.path === path);
    if (!known) throw new HttpError(404, "not_found", "not an evidence report or task file of the plan ref");
    const r = await this.gh(c);
    if (!r?.client) throw new HttpError(409, "conflict", "no GitHub account can read this repository");
    const sha = await this.fileSha(c, r.client, r.repo, path);
    if (!sha) throw new HttpError(404, "not_found", "the file is no longer in the plan ref");
    const b = await this.blob(r.client, r.repo, sha);
    const ev = c.planning.evidence.find((e) => e.path === path);
    return { path, ref: c.planning.ref, url: ev?.url ?? `https://github.com/${r.repo}/blob/${c.planning.ref}/${path}`, text: b.text, truncated: b.truncated, gateLine: parseGateLine(b.text) };
  }
}

/** The observer's agent states, in a fixed class. */
export function activityOf(state: string): TowerAgentActivity {
  if (["claude-busy", "working", "busy", "alive"].includes(state)) return "active";
  if (["claude-permission", "claude-dialog", "claude-typing", "paused", "waiting"].includes(state)) return "waiting";
  if (["claude-idle", "shell", "idle"].includes(state)) return "idle";
  if (["dead", "heartbeat-lost", "ended"].includes(state)) return "down";
  return "unknown";
}
