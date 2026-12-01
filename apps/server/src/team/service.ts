import { randomBytes } from "node:crypto";
import {
  type AccountId,
  type AgentsMode,
  type CorrelationId,
  type CreateTaskRequest,
  nowTimestamp,
  OPEN_TASK_STATES,
  type ProjectId,
  ProjectTeamSettings,
  type ProjectTeamView,
  type SessionId,
  type Task,
  type TaskId,
  type TaskLogEntry,
  type TaskWork,
  TasksFile,
  type TasksView,
  type TeamMember,
} from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { ACTORS, claudeCliEnv, ClaudeCliOrchestrator, fitInline, type Orchestrator, type RunWorkspace, type RuntimeLookup, type SubagentDefinition } from "@aicommander/relay";
import type { AccountsService } from "../accounts/service";
import type { AgentRegistry } from "../agents/registry";
import { listProjectAgents, projectSubagents } from "../agents/project-agents";
import { workerSubagents } from "../agents/workers";
import type { BrainService } from "../brain/importer";
import { redactSecrets } from "../brain/redact";
import { HttpError } from "../http/errors";
import type { WorkspaceService } from "../workspace/service";
import type { CentralAgents } from "./central-agents";
import { Worktrees } from "./worktrees";

/*
 * A project's team (agents choice and named member accounts) and its tasks.
 *
 * Tasks are Commander's own channel between the orchestrator and the members:
 * the orchestrator ends its answer with a <commander-tasks> block, Commander
 * creates the tasks, runs each one on its member's account in the project's
 * work location (up to the member's parallel limit; a task that may edit files
 * works on its own git worktree and branch, never the shared folder) and keeps
 * state, result and one shared log. A member may split its task into pieces;
 * when they end, their branches are merged into its copy and it reviews them.
 * A finished branch reaches GitHub only when the owner sends it (a pull
 * request through Approvals); discarding it leaves the project untouched. The orchestrator hears the outcomes in its next brief. Nothing
 * polls, and nothing interrupted by a restart is re-run by itself.
 */

const TEAM = (p: ProjectId) => ["projects", p, "settings", "team.json"];
const TASKS = (p: ProjectId) => ["projects", p, "tasks", "tasks.json"];
const MAX_TASKS = 500;
const MAX_LOG = 300;
/** Tasks one answer (the orchestrator's, or a member splitting its task) may create. */
const MAX_PER_REPLY = 20;
const MAX_OPEN = 100;
/** Default ceiling on task sessions running at once on this server (AICOMMANDER_MAX_PARALLEL_TASKS). */
export const DEFAULT_MAX_RUNNING = 8;
const RESULT_CHARS = 24_000;
const BRIEF_RESULT_CHARS = 600;
/** Accounts a member can run on: a Claude Code sign-in, or a Z.ai or OpenRouter key (Claude Code against their Anthropic-compatible endpoints). */
const MEMBER_KINDS: readonly string[] = ["claude-cli", "zai-api-key", "openrouter-api-key", "omniroute-key"];
/** Which runtime env an account gives a member. */
const providerOf = (kind: string) =>
  kind === "zai-api-key" ? ("glm" as const) : kind === "openrouter-api-key" ? ("openrouter" as const) : kind === "omniroute-key" ? ("omniroute" as const) : ("claude-code" as const);
/** Account kinds that carry a provider key, which Commander never sends to another machine. */
const KEY_KINDS: Record<string, string> = { "zai-api-key": "a Z.ai key", "openrouter-api-key": "an OpenRouter key", "omniroute-key": "this server's OmniRoute (it answers on this server only)" };
const plain = (s: string, max: number) => s.replace(/[\x00-\x08\x0b-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

export interface TeamDeps {
  store: CommanderStore;
  central: CentralAgents;
  brain: () => BrainService | undefined;
  registry: AgentRegistry;
  lookup: RuntimeLookup | undefined;
  accounts: AccountsService;
  onChange?: (projectId: ProjectId) => void;
}

export class TeamService {
  constructor(private readonly d: TeamDeps) {}

  async settings(projectId: ProjectId): Promise<ProjectTeamSettings | null> {
    return this.d.store.files.readJson(TEAM(projectId), ProjectTeamSettings);
  }

  private async requireProject(projectId: ProjectId, writable = false) {
    const p = await this.d.store.getProject(projectId);
    if (!p) throw new HttpError(404, "not_found", "project not found");
    if (writable && p.status === "archived") throw new HttpError(409, "conflict", "project is archived");
    return p;
  }

  private write(projectId: ProjectId, by: string, fn: (s: ProjectTeamSettings) => ProjectTeamSettings | Promise<ProjectTeamSettings>): Promise<ProjectTeamSettings> {
    return this.d.store.files.mutex.run(`team:${projectId}`, async () => {
      const prev = (await this.settings(projectId)) ?? { version: 1 as const, members: [], updatedAt: nowTimestamp(), updatedBy: "" };
      const next = { ...(await fn(prev)), updatedAt: nowTimestamp(), updatedBy: by.slice(0, 120) };
      await this.d.store.files.writeJson(TEAM(projectId), ProjectTeamSettings, next);
      this.d.onChange?.(projectId);
      return next;
    });
  }

  async projectAgentCount(projectId: ProjectId): Promise<number> {
    const brain = this.d.brain();
    if (!brain) return 0;
    const index = await brain.getIndex(projectId).catch(() => null);
    return index?.documents.filter((x) => x.kind === "agent").length ?? 0;
  }

  async setMode(projectId: ProjectId, mode: AgentsMode, by: string): Promise<ProjectTeamSettings> {
    await this.requireProject(projectId, true);
    const found = await this.projectAgentCount(projectId);
    if (mode === "project" && found === 0) throw new HttpError(409, "conflict", "the project's files have no agents (import them on Project Brain first)");
    return this.write(projectId, by, (s) => ({ ...s, agents: { mode, projectAgentsSeen: found, decidedAt: nowTimestamp(), decidedBy: by.slice(0, 120) } }));
  }

  async setMembers(projectId: ProjectId, members: TeamMember[], by: string): Promise<ProjectTeamSettings> {
    await this.requireProject(projectId, true);
    const names = new Set<string>();
    for (const m of members) {
      if (names.has(m.name)) throw new HttpError(400, "invalid_input", `two members are called "${m.name}"`);
      names.add(m.name);
      const a = await this.d.accounts.get(m.accountId).catch(() => null);
      if (!a) throw new HttpError(400, "invalid_input", `account for "${m.name}" not found`);
      if (!MEMBER_KINDS.includes(a.kind)) throw new HttpError(400, "invalid_input", `"${m.name}": a member is a Claude Code sign-in, a Z.ai (GLM) key, an OpenRouter key or this server's OmniRoute; others cannot work on tasks yet`);
    }
    return this.write(projectId, by, (s) => ({ ...s, members }));
  }

  /** What runs now: the owner's choice, or the earlier behaviour before one was made. */
  async effectiveMode(projectId: ProjectId): Promise<"none" | "central" | "project" | "legacy"> {
    const s = await this.settings(projectId);
    return s?.agents?.mode ?? "legacy";
  }

  /** Agents the orchestrator may delegate to in this project, from exactly the chosen place. */
  async subagentsFor(projectId: ProjectId): Promise<Record<string, SubagentDefinition>> {
    const mode = await this.effectiveMode(projectId);
    const brain = this.d.brain();
    const workers = () => workerSubagents(this.d.registry, this.d.lookup).catch(() => ({}));
    const project = async () => (brain ? await projectSubagents(brain, this.d.lookup, projectId).catch(() => ({})) : {});
    switch (mode) {
      case "none":
        return {};
      case "central":
        // Library files first; a team member of the same name (worker-<id>) cannot clash.
        return { ...(await this.d.central.subagents().catch(() => ({}))), ...(await workers()) };
      case "project":
        return project();
      case "legacy":
        // Before the owner chose: the earlier behaviour (team members, then the project's own agents).
        return { ...(await workers()), ...(await project()) };
    }
  }

  async view(projectId: ProjectId, workLocation: ProjectTeamView["workLocation"], openByMember: Map<string, number>): Promise<ProjectTeamView> {
    await this.requireProject(projectId);
    const s = await this.settings(projectId);
    const found = await this.projectAgentCount(projectId);
    const central = (await this.d.central.list()).length;
    const mode = s?.agents?.mode ?? null;
    const needsChoice = found > 0 && (mode === null || (mode !== "project" && found > (s?.agents?.projectAgentsSeen ?? 0)));
    const members: ProjectTeamView["members"] = [];
    for (const m of s?.members ?? []) {
      const a = await this.d.accounts.get(m.accountId).catch(() => null);
      const reason = !a ? "the account was removed" : a.status.state === "signed-out" ? "the account is signed out" : a.status.state === "failing" ? "the account's last check failed" : undefined;
      members.push({ ...m, account: a ? { label: a.label, kind: a.kind, state: a.status.state } : null, usable: !!a && a.status.state !== "signed-out", ...(reason ? { reason } : {}), open: openByMember.get(m.name) ?? 0 });
    }
    return {
      agents: { mode, effective: mode ?? "legacy", projectAgentsFound: found, centralAgents: central, needsChoice },
      members,
      workLocation,
      ...(workLocation === "ssh" && members.length > 1 ? { note: "On the project's server every member runs under that server's own Claude sign-in; separate accounts apply to folders on this machine." } : {}),
    };
  }

  /** Duplicate names among the project's agents, which would otherwise hide one silently. */
  async duplicateProjectAgents(projectId: ProjectId): Promise<string[]> {
    const brain = this.d.brain();
    if (!brain) return [];
    const { view } = await listProjectAgents(brain, this.d.lookup, projectId);
    const seen = new Map<string, number>();
    for (const a of view.agents) seen.set(a.subagent, (seen.get(a.subagent) ?? 0) + 1);
    return [...seen].filter(([, n]) => n > 1).map(([k]) => k);
  }
}

// ---- tasks -----------------------------------------------------------------------

export type MemberRunner = (input: { member: TeamMember; env: Record<string, string>; workspace: RunWorkspace | null }) => Orchestrator;

export interface TaskDeps {
  store: CommanderStore;
  team: TeamService;
  accounts: AccountsService;
  workspace: WorkspaceService;
  /** Shared steering text for the project (same as the orchestrator gets). */
  steering?: (projectId: ProjectId) => Promise<string>;
  /** Builds the run for one member; overridable for tests. */
  runner?: MemberRunner;
  /** git steps for each edit task's own copy; overridable for tests. */
  worktrees?: Worktrees;
  claudePath?: string | undefined;
  defaultWorkdir?: string | null | undefined;
  /** Task sessions running at once on this server, all projects together. */
  maxRunning?: number;
  onChange?: (projectId: ProjectId) => void;
  audit?: (e: { type: "task.dispatched"; outcome: "succeeded" | "failed" | "refused"; projectId: ProjectId; detail: string }) => Promise<void>;
  now?: () => Date;
}

/** A pull request Commander asks for with a task's branch. */
export interface PullRequestAsk {
  title: string;
  head: string;
  base: string;
  body: string;
  headSha: string;
}

/** One parsed assignment from an answer. */
interface Assignment {
  assignee: string;
  title: string;
  brief: string;
}

/** Only a block that ends the answer counts: one quoted in prose or an example earlier is just text. */
const FINAL_BLOCK = /<commander-tasks>\s*([\s\S]*?)\s*<\/commander-tasks>\s*$/;

/** Splits an answer into its text and the tasks its final block asks for. A malformed block is reported, not guessed. */
export function parseAssignments(text: string): { text: string; assignments: Assignment[]; errors: string[] } {
  const assignments: Assignment[] = [];
  const errors: string[] = [];
  const m = FINAL_BLOCK.exec(text);
  if (!m) return { text: text.trim(), assignments, errors };
  const raw = m[1]!.replace(/^```(?:json)?\s*|\s*```$/g, "");
  try {
    const parsed: unknown = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of list) {
      const o = item as Record<string, unknown>;
      if (!o || typeof o !== "object" || typeof o.assignee !== "string" || typeof o.title !== "string") {
        errors.push("an entry without assignee and title was ignored");
        continue;
      }
      assignments.push({ assignee: o.assignee.trim().toLowerCase(), title: plain(o.title, 200), brief: typeof o.brief === "string" ? o.brief.slice(0, 8000) : "" });
    }
  } catch {
    errors.push("a <commander-tasks> block was not valid JSON and was ignored");
  }
  return { text: text.slice(0, m.index).trim(), assignments, errors };
}

/** Text from a member (or a file it read) never carries a working task block into another prompt. */
const defang = (s: string) => s.replace(/<(\/?)commander-tasks/gi, "‹$1commander-tasks");
/** Secrets (keys, tokens) never reach the task file, the audit record or the conversation. */
const clean = (s: string, max: number) => redactSecrets(s).text.slice(0, max);
const isOpen = (t: Task) => (OPEN_TASK_STATES as readonly string[]).includes(t.state);

export class TaskService {
  private readonly running = new Map<TaskId, { ac: AbortController; projectId: ProjectId; assignee: string }>();
  /** Projects that still have queued tasks: pumped whenever a slot frees, in any project. */
  private readonly waiting = new Set<ProjectId>();
  private readonly now: () => Date;
  private readonly runner: MemberRunner;
  private readonly maxRunning: number;
  private readonly trees: Worktrees;

  constructor(private readonly d: TaskDeps) {
    this.now = d.now ?? (() => new Date());
    this.maxRunning = Math.max(1, Math.min(64, d.maxRunning ?? DEFAULT_MAX_RUNNING));
    this.trees = d.worktrees ?? new Worktrees((pid, script, ms) => d.workspace.shell(pid, script, ms));
    this.runner =
      d.runner ??
      (({ member, env, workspace }) =>
        new ClaudeCliOrchestrator({
          workdir: workspace ? undefined : (d.defaultWorkdir ?? undefined),
          workdirOptional: true,
          claudePath: d.claudePath,
          model: member.model ?? (env.ANTHROPIC_BASE_URL?.includes("api.z.ai") ? "glm-4.6" : undefined),
          env: { ...claudeCliEnv(), ...env },
          maxTurns: 30,
          maxBudgetUsd: 5,
          timeoutMs: 30 * 60_000,
        }));
  }

  get limits(): { maxRunning: number; running: number } {
    return { maxRunning: this.maxRunning, running: this.running.size };
  }

  private async read(projectId: ProjectId): Promise<TasksFile> {
    return (await this.d.store.files.readJson(TASKS(projectId), TasksFile)) ?? { version: 1, tasks: [], log: [] };
  }

  private mutate<T>(projectId: ProjectId, fn: (f: TasksFile) => T | Promise<T>): Promise<T> {
    return this.d.store.files.mutex.run(`tasks:${projectId}`, async () => {
      const f = await this.read(projectId);
      const out = await fn(f);
      // Oldest finished tasks go first when the file is full; open ones, and ones whose copy still
      // waits for a decision, are always kept.
      while (f.tasks.length > MAX_TASKS) {
        const i = f.tasks.findIndex((t) => !isOpen(t) && t.work?.state !== "ready");
        if (i < 0) break;
        f.tasks.splice(i, 1);
      }
      if (f.log.length > MAX_LOG) f.log.splice(0, f.log.length - MAX_LOG);
      await this.d.store.files.writeJson(TASKS(projectId), TasksFile, f);
      this.d.onChange?.(projectId);
      return out;
    });
  }

  /** git steps in one project's repository never overlap. */
  private git<T>(projectId: ProjectId, fn: () => Promise<T>): Promise<T> {
    return this.d.store.files.mutex.run(`git:${projectId}`, fn);
  }

  private entry(who: string, text: string, taskId?: TaskId): TaskLogEntry {
    return { at: nowTimestamp(this.now()), who: who.slice(0, 60), ...(taskId ? { taskId } : {}), text: plain(clean(text, 2000), 1000) };
  }

  private log(projectId: ProjectId, who: string, text: string, taskId?: TaskId): Promise<void> {
    return this.mutate(projectId, (f) => void f.log.push(this.entry(who, text, taskId)));
  }

  private setWork(projectId: ProjectId, taskId: TaskId, work: TaskWork | undefined): Promise<void> {
    return this.mutate(projectId, (f) => {
      const t = f.tasks.find((x) => x.id === taskId);
      if (t) {
        if (work) t.work = work;
        else delete t.work;
      }
    });
  }

  async view(projectId: ProjectId): Promise<TasksView> {
    const f = await this.read(projectId);
    return { tasks: [...f.tasks].reverse(), log: [...f.log].reverse() };
  }

  async openByMember(projectId: ProjectId): Promise<Map<string, number>> {
    const m = new Map<string, number>();
    for (const t of (await this.read(projectId)).tasks) if (isOpen(t)) m.set(t.assignee, (m.get(t.assignee) ?? 0) + 1);
    return m;
  }

  async create(
    projectId: ProjectId,
    req: CreateTaskRequest,
    by: { who: "owner" | "orchestrator" | "member"; name?: string; parentId?: TaskId; sessionId?: SessionId; correlationId?: CorrelationId },
  ): Promise<Task> {
    const p = await this.d.store.getProject(projectId);
    if (!p) throw new HttpError(404, "not_found", "project not found");
    if (p.status !== "active") throw new HttpError(409, "conflict", `project is ${p.status}: no new tasks`);
    const s = await this.d.team.settings(projectId);
    if (!s?.members.some((m) => m.name === req.assignee)) throw new HttpError(400, "invalid_input", `"${req.assignee}" is not a member of this project`);
    const task = await this.mutate(projectId, (f) => {
      if (f.tasks.filter(isOpen).length >= MAX_OPEN) throw new HttpError(409, "conflict", `this project already has ${MAX_OPEN} open tasks`);
      const t: Task = {
        id: `task_${randomBytes(8).toString("hex")}` as TaskId,
        projectId,
        title: req.title,
        brief: req.brief,
        assignee: req.assignee,
        state: "queued",
        createdBy: by.who,
        ...(by.parentId ? { parentId: by.parentId } : {}),
        ...(by.sessionId ? { sessionId: by.sessionId } : {}),
        ...(by.correlationId ? { correlationId: by.correlationId } : {}),
        createdAt: nowTimestamp(this.now()),
      };
      f.tasks.push(t);
      f.log.push(this.entry(by.name ?? by.who, `assigned "${t.title}" to ${t.assignee}`, t.id));
      return t;
    });
    this.pump(projectId);
    return task;
  }

  /** Cancels a task; a task waiting for its pieces cancels them too. A running one stops through its run. */
  async cancel(projectId: ProjectId, taskId: TaskId, by: string): Promise<Task> {
    const stop: TaskId[] = [];
    const t = await this.mutate(projectId, (f) => {
      const t = f.tasks.find((x) => x.id === taskId);
      if (!t) throw new HttpError(404, "not_found", "task not found");
      if (!isOpen(t)) throw new HttpError(409, "conflict", `task is already ${t.state}`);
      const close = (x: Task) => {
        if (x.state === "running") stop.push(x.id);
        else {
          x.state = "cancelled";
          x.finishedAt = nowTimestamp(this.now());
        }
      };
      for (const c of f.tasks.filter((x) => x.parentId === t.id && isOpen(x))) close(c);
      close(t);
      f.log.push(this.entry(by, t.state === "cancelled" ? `cancelled "${t.title}"` : `asked to stop "${t.title}"`, t.id));
      return { ...t };
    });
    for (const id of stop) this.running.get(id)?.ac.abort();
    if (t.state === "cancelled" && t.work?.state === "ready") await this.dropWork(projectId, t, "cancelled");
    return t;
  }

  /** Stops every running task (emergency stop). Queued ones stay queued. */
  stopAll(): number {
    for (const r of this.running.values()) r.ac.abort();
    return this.running.size;
  }

  /** At startup: a task that was running when Commander stopped is never re-run by itself. */
  async recover(): Promise<void> {
    for (const p of await this.d.store.listProjects()) {
      const f = await this.read(p.id);
      if (f.tasks.some((t) => t.state === "running")) {
        await this.mutate(p.id, (f) => {
          for (const t of f.tasks.filter((x) => x.state === "running")) {
            t.state = "interrupted";
            t.finishedAt = nowTimestamp(this.now());
            t.error = "Commander restarted while this task ran; it was not run again. Its own copy (if any) is kept: discard it or assign the task again.";
            f.log.push(this.entry("commander", `"${t.title}" (${t.assignee}) was interrupted by a restart`, t.id));
          }
        });
      }
      // A parent whose pieces all ended while Commander was down goes on to its review.
      for (const t of (await this.read(p.id)).tasks.filter((x) => x.state === "waiting")) await this.settle(p.id, t.id).catch(() => undefined);
      if ((await this.read(p.id)).tasks.some((t) => t.state === "queued")) this.pump(p.id);
    }
  }

  /** Starts queued tasks within each member's parallel limit and the server's ceiling. */
  pump(projectId: ProjectId): void {
    this.waiting.add(projectId);
    void this.pumpAll().catch(() => undefined);
  }

  private pumping = Promise.resolve();
  private pumpAll(): Promise<void> {
    // One pump at a time, so two finishing tasks never start the same next one.
    this.pumping = this.pumping
      .then(async () => {
        for (const projectId of [...this.waiting]) {
          if (this.running.size >= this.maxRunning) return;
          const left = await this.pumpProject(projectId);
          if (!left) this.waiting.delete(projectId);
        }
      })
      .catch(() => undefined);
    return this.pumping;
  }

  /** Returns whether queued tasks are left in the project. Every task has its own copy, so edit tasks run in parallel too. */
  private async pumpProject(projectId: ProjectId): Promise<boolean> {
    const [f, s] = await Promise.all([this.read(projectId), this.d.team.settings(projectId)]);
    const perMember = new Map<string, number>();
    for (const r of this.running.values()) if (r.projectId === projectId) perMember.set(r.assignee, (perMember.get(r.assignee) ?? 0) + 1);
    let left = false;
    for (const t of f.tasks) {
      if (t.state !== "queued") continue;
      const limit = s?.members.find((m) => m.name === t.assignee)?.parallel ?? 1;
      if (this.running.size >= this.maxRunning || (perMember.get(t.assignee) ?? 0) >= limit) {
        left = true;
        continue;
      }
      perMember.set(t.assignee, (perMember.get(t.assignee) ?? 0) + 1);
      await this.start(projectId, t.id, t.assignee);
    }
    return left;
  }

  private async finish(projectId: ProjectId, taskId: TaskId, patch: Partial<Task>, log: string, who: string): Promise<Task | null> {
    const safe: Partial<Task> = { ...patch, ...(patch.error ? { error: clean(patch.error, 1000) } : {}), ...(patch.result ? { result: clean(patch.result, RESULT_CHARS) } : {}) };
    const write = () =>
      this.mutate(projectId, (f) => {
        const t = f.tasks.find((x) => x.id === taskId);
        if (!t) return null;
        Object.assign(t, safe, safe.state === "waiting" ? {} : { finishedAt: nowTimestamp(this.now()) });
        f.log.push(this.entry(who, log, t.id));
        return { ...t };
      });
    // A failed write is retried once, so a passing disk hiccup does not leave the task "running".
    return write().catch(async () => {
      await new Promise((r) => setTimeout(r, 500));
      return write();
    });
  }

  private async start(projectId: ProjectId, taskId: TaskId, assignee: string): Promise<void> {
    const ac = new AbortController();
    this.running.set(taskId, { ac, projectId, assignee });
    let task: Task | null = null;
    try {
      task = await this.mutate(projectId, (f) => {
        const t = f.tasks.find((x) => x.id === taskId);
        if (!t || t.state !== "queued") return null;
        t.state = "running";
        t.startedAt = nowTimestamp(this.now());
        return { ...t };
      });
    } catch {
      task = null;
    }
    if (!task) {
      this.running.delete(taskId);
      return;
    }
    const started = task;
    void this.run(projectId, started, ac.signal).finally(() => {
      this.running.delete(taskId);
      void (started.parentId ? this.settle(projectId, started.parentId) : Promise.resolve()).catch(() => undefined);
      this.pump(projectId);
    });
  }

  /** When the last piece of a waiting parent ends, the parent's member reviews them. */
  private async settle(projectId: ProjectId, parentId: TaskId): Promise<void> {
    const queued = await this.mutate(projectId, (f) => {
      const parent = f.tasks.find((t) => t.id === parentId);
      if (!parent || parent.state !== "waiting") return null;
      const pieces = f.tasks.filter((t) => t.parentId === parentId);
      if (pieces.some(isOpen)) return null;
      parent.state = "queued";
      parent.reviewing = true;
      const done = pieces.filter((t) => t.state === "done").length;
      f.log.push(this.entry("commander", `all ${pieces.length} piece(s) of "${parent.title}" ended (${done} done); ${parent.assignee} reviews them next`, parent.id));
      return { ...parent };
    });
    if (queued) this.pump(projectId);
  }

  /** Removes a task's copy (and its branch), and its pieces' branches: nothing it did reaches the project. */
  private async dropWork(projectId: ProjectId, task: Task, why: string): Promise<void> {
    await this.cleanPieces(projectId, task.id);
    if (!task.work || task.work.state === "discarded" || task.work.state === "pushed" || task.work.state === "publishing") return;
    const r = await this.git(projectId, () => this.trees.remove(projectId, task.work!));
    await this.setWork(projectId, task.id, { ...task.work, state: "discarded" });
    await this.log(projectId, "commander", r.ok ? `the copy of "${task.title}" was discarded (${why})` : `the copy of "${task.title}" could not be removed: ${r.reason ?? "git failed"}`, task.id);
  }

  /** Removes the branches a parent's pieces left (after its review, or when it ends otherwise). */
  private async cleanPieces(projectId: ProjectId, parentId: TaskId): Promise<void> {
    const pieces = (await this.read(projectId)).tasks.filter((t) => t.parentId === parentId && !isOpen(t) && t.work && ["ready", "merged", "conflict"].includes(t.work.state));
    for (const t of pieces) {
      const r = await this.git(projectId, () => this.trees.remove(projectId, t.work!)).catch(() => ({ ok: false }));
      if (r.ok && t.work!.state === "ready") await this.setWork(projectId, t.id, { ...t.work!, state: "discarded" });
    }
  }

  /** The pieces' outcomes for the review run; in edit mode their branches are merged into the parent's copy first. */
  private async reviewNote(projectId: ProjectId, parent: Task): Promise<{ note: string; leftovers: Task[] }> {
    const pieces = (await this.read(projectId)).tasks.filter((t) => t.parentId === parent.id);
    const toMerge = pieces.filter((t) => t.state === "done" && t.work?.state === "ready");
    const merged = parent.work && toMerge.length ? await this.git(projectId, () => this.trees.mergePieces(projectId, parent.work!, toMerge.map((t) => ({ id: t.id, title: t.title, work: t.work! })))) : new Map();
    const lines: string[] = [];
    const leftovers: Task[] = [];
    for (const t of pieces) {
      const what = t.state === "done" ? (t.result ?? "") : (t.error ?? t.state);
      let where = "";
      const m = merged.get(t.id);
      if (m?.merged) {
        where = " Its changes are merged into your copy.";
        await this.setWork(projectId, t.id, { ...t.work!, state: "merged" });
        leftovers.push(t);
      } else if (m && !m.merged) {
        where = ` Its changes did NOT merge cleanly into your copy. Redo them by hand if they are right. Its diff:\n${defang(m.diff)}`;
        await this.setWork(projectId, t.id, { ...t.work!, state: "conflict" });
        leftovers.push(t);
      } else if (t.work?.state === "empty") where = " It changed no files.";
      lines.push(`- ${t.assignee}, "${t.title}": ${t.state}. ${plain(defang(what), 2000)}${where}`);
    }
    const conflicts = [...merged.values()].filter((m) => !m.merged).length;
    if (merged.size) await this.log(projectId, "commander", `merged ${merged.size - conflicts} piece(s) into "${parent.title}"${conflicts ? `; ${conflicts} did not merge cleanly and went to ${parent.assignee} to redo` : ""}`, parent.id);
    return { note: clean(lines.join("\n"), 60_000), leftovers };
  }

  private async run(projectId: ProjectId, task: Task, signal: AbortSignal): Promise<void> {
    let work: TaskWork | undefined = task.work;
    const fail = async (raw: string, outcome: "failed" | "refused" = "failed") => {
      const why = clean(raw, 1000);
      await this.finish(projectId, task.id, { state: signal.aborted ? "cancelled" : "failed", error: why }, signal.aborted ? `"${task.title}" stopped` : `"${task.title}" failed: ${why}`, "commander");
      await this.d.audit?.({ type: "task.dispatched", outcome, projectId, detail: `${task.assignee}: ${task.title}: ${why}`.slice(0, 500) }).catch(() => undefined);
      await this.tellSession(task, `Task "${task.title}" for ${task.assignee} did not run: ${why}`);
      if (work) await this.dropWork(projectId, { ...task, work }, "the task did not finish");
    };
    try {
      const p = await this.d.store.getProject(projectId);
      if (!p || p.status !== "active") return void (await fail(`the project is ${p?.status ?? "gone"}`, "refused"));
      const settings = await this.d.team.settings(projectId);
      const member = settings?.members.find((m) => m.name === task.assignee);
      if (!member) return void (await fail(`"${task.assignee}" is no longer a member of this project`, "refused"));
      const account = await this.d.accounts.get(member.accountId as AccountId).catch(() => null);
      if (!account || !MEMBER_KINDS.includes(account.kind)) return void (await fail(`the account for "${member.name}" cannot be used`, "refused"));
      let place: { workspace: RunWorkspace } | null;
      try {
        place = await this.d.workspace.resolve(projectId);
      } catch (e) {
        return void (await fail(e instanceof Error ? e.message : "the work location cannot be used"));
      }
      // A member always starts its own session: it never continues the owner's existing one.
      let workspace = place ? (({ existingSession: _drop, ...w }) => w as RunWorkspace)(place.workspace) : null;
      // A key is never sent to another machine: a GLM member works on folders on this machine only.
      if (KEY_KINDS[account.kind] && workspace?.kind === "ssh") return void (await fail(`"${member.name}" uses ${KEY_KINDS[account.kind]}, which Commander does not send to the project's server; give the task to a Claude Code member`, "refused"));
      let env: Record<string, string>;
      try {
        env = await this.d.accounts.envFor(providerOf(account.kind), member.accountId as AccountId);
      } catch (e) {
        return void (await fail(`the account for "${member.name}" cannot be used (${e instanceof Error ? e.message : "unknown error"})`, "refused"));
      }
      const access = workspace?.access ?? "read";
      // An edit task never works in the shared folder: it gets its own copy (worktree + branch).
      // Work that started on its own copy never goes on in the shared folder (edits were turned off meanwhile).
      const parentWork = task.parentId ? (await this.read(projectId)).tasks.find((t) => t.id === task.parentId)?.work : undefined;
      if ((work || parentWork) && access !== "write") return void (await fail("edit access for this project was turned off (or the emergency stop is on) while this work was under way; its copy is kept out of the shared folder", "refused"));
      if (workspace && access === "write") {
        const parent = task.parentId ? (await this.read(projectId)).tasks.find((t) => t.id === task.parentId) : undefined;
        if (task.parentId && !parent?.work) return void (await fail("the parent task has no copy to start this piece from", "refused"));
        const copy = await this.git(projectId, () => this.trees.prepare(projectId, task.id, parent?.work));
        if (!copy.ok) {
          // A half-made copy (a timeout during `git worktree add`) is not left behind.
          if (!work) await this.git(projectId, () => this.trees.cleanup(projectId, task.id)).catch(() => undefined);
          return void (await fail(copy.reason, "refused"));
        }
        if (!work) {
          work = copy.work;
          await this.setWork(projectId, task.id, work);
        }
        workspace = { ...workspace, path: copy.cwd };
      }
      const runner = this.runner({ member, env, workspace });
      const status = runner.status();
      if (status.state !== "ready") return void (await fail(status.reason ?? "the Claude CLI is not ready"));
      await this.d.audit?.({ type: "task.dispatched", outcome: "succeeded", projectId, detail: `${member.name} (${account.label}, ${access}${work ? `, ${work.branch}` : ""}): ${task.title}`.slice(0, 500) }).catch(() => undefined);
      await this.mutate(projectId, (f) => {
        const t = f.tasks.find((x) => x.id === task.id);
        if (t) t.ranAs = { accountLabel: account.label.slice(0, 120), model: member.model, access };
        f.log.push(this.entry(member.name, `${task.reviewing ? "reviewing the pieces of" : "started"} "${task.title}" on ${account.label} (${work ? `own copy on ${work.branch}` : access === "write" ? "may edit" : "read-only"})`, task.id));
      });
      const review = task.reviewing ? await this.reviewNote(projectId, { ...task, ...(work ? { work } : {}) }) : null;
      const steering = (await this.d.steering?.(projectId).catch(() => "")) ?? "";
      // A top-level task may be split into pieces (one level), within the members' limits.
      const canSplit = !task.parentId && !task.reviewing;
      const team = (settings?.members ?? []).map((m) => `- ${m.name}${m.role ? `: ${m.role}` : ""} (runs ${m.parallel} at once)`);
      const prompt = [
        steering,
        `[Commander: you are "${member.name}", a member account working on the project "${p.name}"${member.role ? ` (your part: ${member.role})` : ""}. The orchestrator assigned you the task below through Commander. Work only on this task. When you are done, end with a short summary: what you did, which files you changed, what is left and anything you could not verify.]`,
        work
          ? `[You work in your own copy of the project (git branch ${work.branch}), not in the shared folder. Commander saves your changes on that branch when you finish. Do not switch branches, push, or touch other folders. Nothing you change reaches the project until it is reviewed${task.parentId ? " by the task's lead" : " and the owner sends it on"}.]`
          : "",
        review
          ? `[The pieces of this task have ended. You are the lead: review their work, check it is correct and fits together, fix what is wrong and finish what is missing. Pieces:\n${review.note}]`
          : canSplit
            ? [
                "[If the task is better done as several independent pieces, you may split it: end your answer with one block like this, and Commander runs the pieces in parallel on the members below, each in its own copy, and hands you their work to review when they end. Each brief must stand on its own.",
                "Members:",
                ...team,
                `<commander-tasks>[{"assignee":"<member name>","title":"<short title>","brief":"<what to do, where, what done looks like>"}]</commander-tasks>`,
                `At most ${MAX_PER_REPLY} pieces. Pieces cannot be split again.]`,
              ].join("\n")
            : task.parentId
              ? "[This is a piece split off from a larger task: do it yourself; it cannot be split again.]"
              : "",
        `Task: ${task.title}`,
        task.brief,
      ]
        .filter(Boolean)
        .join("\n\n");
      const res = await runner.run({ prompt, signal, ...(workspace ? { workspace } : {}) });
      if (signal.aborted) {
        await this.finish(projectId, task.id, { state: "cancelled", ...(res.text ? { result: res.text } : {}) }, `"${task.title}" stopped`, "commander");
        if (work) await this.dropWork(projectId, { ...task, work }, "stopped");
        return;
      }
      if (!res.ok) {
        const why = clean(res.error ?? "unknown error", 1000);
        await this.finish(projectId, task.id, { state: "failed", error: why, ...(res.text ? { result: res.text } : {}), ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}) }, `"${task.title}" failed: ${why}`, member.name);
        await this.tellSession(task, `Task "${task.title}" for ${member.name} failed: ${why}`);
        if (work) await this.dropWork(projectId, { ...task, work }, "the task failed");
        return;
      }
      // Save the member's changes on its branch before any piece starts from it.
      let changes = "";
      if (work) {
        const w = work;
        const c = await this.git(projectId, () => this.trees.commit(projectId, w, member.name, `${task.reviewing ? "Review" : "Task"}: ${task.title}`));
        if (!c.ok) return void (await fail(c.reason));
        changes = c.changes;
        work = { ...w, headSha: c.headSha, changes: c.changes, state: c.empty ? "empty" : "ready" };
        await this.setWork(projectId, task.id, work);
      }
      // Pieces the member split off; the block itself is not kept in its result.
      let text = res.text;
      let split = "";
      let pieces = 0;
      if (text.includes("<commander-tasks>")) {
        const parsed = parseAssignments(text);
        if (parsed.assignments.length || parsed.errors.length) {
          text = parsed.text;
          if (!canSplit) split = "[This run asked to split again; Commander does not split pieces or reviews further.]";
          else {
            // Pieces start from this task's branch, so it stays until the review.
            if (work?.state === "empty") work = { ...work, state: "ready" };
            if (work) await this.setWork(projectId, task.id, work);
            const r = await this.createAll(projectId, parsed, { who: "member", name: member.name, parentId: task.id, ...(task.sessionId ? { sessionId: task.sessionId } : {}), ...(task.correlationId ? { correlationId: task.correlationId } : {}) });
            split = r.note;
            pieces = r.made;
          }
        }
      }
      const result = [text, split].filter(Boolean).join("\n\n") || "(no text)";
      const cost = { ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}), ...(res.numTurns !== undefined ? { numTurns: res.numTurns } : {}) };
      if (pieces > 0) {
        await this.finish(projectId, task.id, { state: "waiting", result, ...cost }, `split "${task.title}" into ${pieces} piece(s)`, member.name);
        await this.tellSession(task, `${member.name} split "${task.title}" into ${pieces} piece(s); it reviews them when they end.`);
        // All pieces may already be refused.
        await this.settle(projectId, task.id);
        return;
      }
      // Copies are tidied before the task shows as done.
      // A piece's copy is no longer needed once its branch holds the work; the parent merges the branch.
      if (work && task.parentId) {
        const w = work;
        if (w.state === "empty") await this.dropWork(projectId, { ...task, work: w }, "no changes");
        else await this.git(projectId, () => this.trees.remove(projectId, w, true));
      }
      if (work && !task.parentId && work.state === "empty") await this.dropWork(projectId, { ...task, work }, "no changes");
      // After a review, the pieces' branches are in the lead's branch (or were handed over as diffs).
      if (review) await this.cleanPieces(projectId, task.id);
      await this.finish(projectId, task.id, { state: "done", result, reviewing: false, ...cost }, task.reviewing ? `reviewed the pieces and finished "${task.title}"` : `finished "${task.title}"`, member.name);
      const onBranch = work && !task.parentId && work.state === "ready" ? `\n\nThe changes are on branch ${work.branch}, not in the project yet. The owner sends them to GitHub as a pull request, or discards them, on Team & tasks.\n${changes}` : "";
      await this.tellSession(task, `${member.name} finished "${task.title}":\n\n${clean(defang(result), RESULT_CHARS)}${onBranch}`);
    } catch (e) {
      await fail(e instanceof Error ? e.message : "unknown error").catch(() => undefined);
    }
  }

  /** Throws a finished top-level task's copy away. The project is left exactly as it was. */
  async discard(projectId: ProjectId, taskId: TaskId, by: string): Promise<Task> {
    const t = await this.mutate(projectId, (f) => {
      const t = f.tasks.find((x) => x.id === taskId);
      if (!t) throw new HttpError(404, "not_found", "task not found");
      if (t.parentId) throw new HttpError(409, "conflict", "a piece's work belongs to its lead's task");
      if (isOpen(t)) throw new HttpError(409, "conflict", "stop the task first");
      if (!t.work || t.work.state !== "ready") throw new HttpError(409, "conflict", "this task has no copy waiting for a decision");
      return { ...t };
    });
    await this.dropWork(projectId, t, `discarded by ${by}`);
    return (await this.read(projectId)).tasks.find((x) => x.id === taskId)!;
  }

  /**
   * Sends a finished top-level task's branch on. The pull request is checked first (`pr.check`),
   * then the branch is pushed from the work location to the project's GitHub repository, then the
   * pull request is asked for through Approvals (`pr.request`). Nothing is merged here; GitHub's
   * own rules stay in force. While it runs, a second send or a discard is refused.
   */
  async publish(
    projectId: ProjectId,
    taskId: TaskId,
    by: string,
    repo: string,
    pr: { check: (p: PullRequestAsk) => void; request: (p: PullRequestAsk) => Promise<{ id: string }> },
  ): Promise<Task> {
    const t = await this.mutate(projectId, (f) => {
      const t = f.tasks.find((x) => x.id === taskId);
      if (!t) throw new HttpError(404, "not_found", "task not found");
      if (t.parentId) throw new HttpError(409, "conflict", "a piece goes to its lead, not to GitHub");
      if (t.state !== "done" || !t.work || t.work.state !== "ready") throw new HttpError(409, "conflict", "only a finished task with changes waiting for a decision can be sent");
      if (!t.work.baseBranch) throw new HttpError(409, "conflict", "the work location was not on a branch when the task started, so there is no branch to open the pull request against");
      const before = { ...t };
      t.work = { ...t.work, state: "publishing" };
      return before;
    });
    const work = t.work!;
    const back = (state: TaskWork["state"], extra: Partial<TaskWork> = {}) => this.setWork(projectId, t.id, { ...work, ...extra, state });
    let ask: PullRequestAsk;
    try {
      const head = await this.git(projectId, () => this.trees.headOf(projectId, work));
      if (!head) throw new HttpError(409, "conflict", "the task's branch is gone from the work location");
      ask = { title: t.title, head: work.branch, base: work.baseBranch!, body: clean(`Work by ${t.assignee} through aiCommander.\n\n${t.result ?? ""}\n\nChanges:\n${work.changes ?? ""}`, 18_000), headSha: head };
      pr.check(ask);
      const pushed = await this.git(projectId, () => this.trees.push(projectId, work, repo, head));
      if (!pushed.ok) throw new HttpError(409, "conflict", pushed.reason);
    } catch (e) {
      await back("ready");
      throw e;
    }
    // From here the branch is on GitHub: it is recorded as pushed even if the request fails.
    try {
      const approval = await pr.request(ask);
      await back("pushed", { headSha: ask.headSha, approvalId: approval.id });
      await this.log(projectId, by, `sent "${t.title}" to GitHub (${work.branch}); the pull request waits for approval`, t.id);
    } catch (e) {
      await back("pushed", { headSha: ask.headSha });
      await this.log(projectId, by, `pushed "${t.title}" to GitHub (${work.branch}), but the pull request could not be requested: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}`, t.id);
      throw e;
    }
    // The copy is not needed any more: the branch is on GitHub.
    await this.git(projectId, () => this.trees.remove(projectId, work, true)).catch(() => undefined);
    return (await this.read(projectId)).tasks.find((x) => x.id === taskId)!;
  }

  /** Posts an outcome into the conversation the task came from, when it is still open. */
  private async tellSession(task: Task, text: string): Promise<void> {
    if (!task.sessionId) return;
    await this.d.store
      .appendMessage(task.projectId, task.sessionId, {
        sender: ACTORS.relay,
        recipients: [],
        kind: "system",
        content: { type: "text", text: fitInline(text) },
        ...(task.correlationId ? { correlationId: task.correlationId } : {}),
        resourceRefs: [{ system: "task", id: task.id }],
      })
      .catch(() => undefined);
  }

  private async createAll(projectId: ProjectId, parsed: ReturnType<typeof parseAssignments>, by: Parameters<TaskService["create"]>[2]): Promise<{ note: string; made: number }> {
    const notes = [...parsed.errors];
    const made: string[] = [];
    for (const a of parsed.assignments.slice(0, MAX_PER_REPLY)) {
      try {
        const t = await this.create(projectId, { title: a.title || "Task", brief: a.brief, assignee: a.assignee }, by);
        made.push(`"${t.title}" to ${t.assignee}`);
      } catch (e) {
        notes.push(`"${a.title}" for ${a.assignee} was not created: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}`);
      }
    }
    if (parsed.assignments.length > MAX_PER_REPLY) notes.push(`only the first ${MAX_PER_REPLY} tasks were taken`);
    const note = [made.length ? `Commander assigned ${made.length} task(s): ${made.join("; ")}.` : "", ...notes].filter(Boolean).join(" ");
    return { note: note ? `[${note}]` : "", made: made.length };
  }

  // ---- orchestrator side ------------------------------------------------------------

  /**
   * What the orchestrator is told about the members, and up to ten outcomes it has not heard yet.
   * Nothing is marked as heard here: the relay calls `markReported` once the brief was really sent.
   */
  async briefFor(projectId: ProjectId): Promise<{ text: string; reportIds: string[] }> {
    const s = await this.d.team.settings(projectId);
    if (!s?.members.length) return { text: "", reportIds: [] };
    const f = await this.read(projectId);
    const open = new Map<string, number>();
    for (const t of f.tasks) if (isOpen(t)) open.set(t.assignee, (open.get(t.assignee) ?? 0) + 1);
    const writing = (await this.d.workspace.resolve(projectId).catch(() => null))?.workspace.access === "write";
    const lines = s.members.map((m) => `- ${m.name}${m.role ? `: ${m.role}` : ""} (runs ${m.parallel} at once; ${open.get(m.name) ?? 0} open task(s))`);
    const unheard = f.tasks.filter((t) => !t.reported && !isOpen(t)).slice(0, 10);
    const news = unheard.map((t) => {
      const what = t.state === "done" ? (t.result ?? "") : (t.error ?? t.state);
      return `- ${t.assignee}, "${t.title}"${t.parentId ? " (a piece of a larger task)" : ""}: ${t.state}. ${plain(defang(what), BRIEF_RESULT_CHARS)}`;
    });
    const text = [
      `[Commander team: this project has member accounts you can hand tasks to. Commander runs each task on that member's own account in this project's work location, with the same access you have, and reports the outcome back to you. A member may split its task into pieces that run in parallel; it reviews them when they end. Nobody needs to poll.${writing ? " Each task that edits works on its own copy (a git branch), never your folder: its changes reach the project only when the owner sends the branch to GitHub as a pull request." : ""}`,
      "Members:",
      ...lines,
      ...(news.length ? ["Outcomes since you last heard:", ...news] : []),
      `To assign work, end your answer with one block like this (at most ${MAX_PER_REPLY} tasks; each brief says exactly what to do, where, and what done looks like):`,
      '<commander-tasks>[{"assignee":"<member name>","title":"<short title>","brief":"<what to do>"}]</commander-tasks>',
      "Assign only work a member can finish on its own. Say in your answer what you assigned and why.]",
    ].join("\n");
    return { text, reportIds: unheard.map((t) => t.id) };
  }

  /** The orchestrator really received these outcomes. */
  async markReported(projectId: ProjectId, ids: string[]): Promise<void> {
    if (!ids.length) return;
    const want = new Set(ids);
    await this.mutate(projectId, (f) => {
      for (const t of f.tasks) if (want.has(t.id)) t.reported = true;
    });
  }

  /** Creates the tasks an orchestrator answer asked for; returns the answer without the block plus a short note. */
  async fromOrchestrator(projectId: ProjectId, sessionId: SessionId, correlationId: CorrelationId, text: string): Promise<{ text: string }> {
    if (!text.includes("<commander-tasks>")) return { text };
    const parsed = parseAssignments(text);
    if (!parsed.assignments.length && !parsed.errors.length) return { text };
    const r = await this.createAll(projectId, parsed, { who: "orchestrator", sessionId, correlationId });
    return { text: [parsed.text, r.note].filter(Boolean).join("\n\n") };
  }
}
