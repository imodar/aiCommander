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
import { HttpError } from "../http/errors";
import type { WorkspaceService } from "../workspace/service";
import type { CentralAgents } from "./central-agents";

/*
 * A project's team (agents choice and named member accounts) and its tasks.
 *
 * Tasks are Commander's own channel between the orchestrator and the members:
 * the orchestrator ends its answer with a <commander-tasks> block, Commander
 * creates the tasks, runs each one on its member's account in the project's
 * work location (one at a time per member) and keeps state, result and one
 * shared log. The orchestrator hears the outcomes in its next brief. Nothing
 * polls, and nothing interrupted by a restart is re-run by itself.
 */

const TEAM = (p: ProjectId) => ["projects", p, "settings", "team.json"];
const TASKS = (p: ProjectId) => ["projects", p, "tasks", "tasks.json"];
const MAX_TASKS = 500;
const MAX_LOG = 300;
const MAX_PER_REPLY = 8;
const MAX_RUNNING = 3;
const RESULT_CHARS = 24_000;
const BRIEF_RESULT_CHARS = 600;
/** Accounts a member can run on: a Claude Code sign-in, or a Z.ai key (Claude Code against GLM's Anthropic-compatible endpoint). */
const MEMBER_KINDS: readonly string[] = ["claude-cli", "zai-api-key"];
/** Which runtime env an account gives a member. */
const providerOf = (kind: string) => (kind === "zai-api-key" ? ("glm" as const) : ("claude-code" as const));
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
      if (!MEMBER_KINDS.includes(a.kind)) throw new HttpError(400, "invalid_input", `"${m.name}": a member is a Claude Code sign-in or a Z.ai (GLM) key; others cannot work on tasks yet`);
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
  claudePath?: string | undefined;
  defaultWorkdir?: string | null | undefined;
  onChange?: (projectId: ProjectId) => void;
  audit?: (e: { type: "task.dispatched"; outcome: "succeeded" | "failed" | "refused"; projectId: ProjectId; detail: string }) => Promise<void>;
  now?: () => Date;
}

/** One parsed assignment from an orchestrator answer. */
interface Assignment {
  assignee: string;
  title: string;
  brief: string;
}

const BLOCK = /<commander-tasks>\s*([\s\S]*?)\s*<\/commander-tasks>/g;

/** Splits an orchestrator answer into its text and the tasks it asked for. Malformed blocks are reported, not guessed. */
export function parseAssignments(text: string): { text: string; assignments: Assignment[]; errors: string[] } {
  const assignments: Assignment[] = [];
  const errors: string[] = [];
  const cleaned = text.replace(BLOCK, (_m, body: string) => {
    const raw = body.replace(/^```(?:json)?\s*|\s*```$/g, "");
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
    return "";
  });
  return { text: cleaned.trim(), assignments, errors };
}

export class TaskService {
  private readonly running = new Map<TaskId, AbortController>();
  private readonly now: () => Date;
  private readonly runner: MemberRunner;

  constructor(private readonly d: TaskDeps) {
    this.now = d.now ?? (() => new Date());
    this.runner =
      d.runner ??
      (({ member, env, workspace }) =>
        new ClaudeCliOrchestrator({
          workdir: workspace ? undefined : (d.defaultWorkdir ?? undefined),
          workdirOptional: true,
          claudePath: d.claudePath,
          model: member.model ?? (env.ANTHROPIC_BASE_URL ? "glm-4.6" : undefined),
          env: { ...claudeCliEnv(), ...env },
          maxTurns: 30,
          maxBudgetUsd: 5,
          timeoutMs: 30 * 60_000,
        }));
  }

  private async read(projectId: ProjectId): Promise<TasksFile> {
    return (await this.d.store.files.readJson(TASKS(projectId), TasksFile)) ?? { version: 1, tasks: [], log: [] };
  }

  private mutate<T>(projectId: ProjectId, fn: (f: TasksFile) => T | Promise<T>): Promise<T> {
    return this.d.store.files.mutex.run(`tasks:${projectId}`, async () => {
      const f = await this.read(projectId);
      const out = await fn(f);
      // Oldest finished tasks go first when the file is full; open ones are always kept.
      while (f.tasks.length > MAX_TASKS) {
        const i = f.tasks.findIndex((t) => !(OPEN_TASK_STATES as readonly string[]).includes(t.state));
        if (i < 0) break;
        f.tasks.splice(i, 1);
      }
      if (f.log.length > MAX_LOG) f.log.splice(0, f.log.length - MAX_LOG);
      await this.d.store.files.writeJson(TASKS(projectId), TasksFile, f);
      this.d.onChange?.(projectId);
      return out;
    });
  }

  private entry(who: string, text: string, taskId?: TaskId): TaskLogEntry {
    return { at: nowTimestamp(this.now()), who: who.slice(0, 60), ...(taskId ? { taskId } : {}), text: plain(text, 1000) };
  }

  async view(projectId: ProjectId): Promise<TasksView> {
    const f = await this.read(projectId);
    return { tasks: [...f.tasks].reverse(), log: [...f.log].reverse() };
  }

  async openByMember(projectId: ProjectId): Promise<Map<string, number>> {
    const m = new Map<string, number>();
    for (const t of (await this.read(projectId)).tasks) if ((OPEN_TASK_STATES as readonly string[]).includes(t.state)) m.set(t.assignee, (m.get(t.assignee) ?? 0) + 1);
    return m;
  }

  async create(projectId: ProjectId, req: CreateTaskRequest, by: { who: "owner" | "orchestrator"; sessionId?: SessionId; correlationId?: CorrelationId }): Promise<Task> {
    const p = await this.d.store.getProject(projectId);
    if (!p) throw new HttpError(404, "not_found", "project not found");
    if (p.status !== "active") throw new HttpError(409, "conflict", `project is ${p.status}: no new tasks`);
    const s = await this.d.team.settings(projectId);
    if (!s?.members.some((m) => m.name === req.assignee)) throw new HttpError(400, "invalid_input", `"${req.assignee}" is not a member of this project`);
    const task = await this.mutate(projectId, (f) => {
      if (f.tasks.filter((t) => (OPEN_TASK_STATES as readonly string[]).includes(t.state)).length >= 50) throw new HttpError(409, "conflict", "this project already has 50 open tasks");
      const t: Task = {
        id: `task_${randomBytes(8).toString("hex")}` as TaskId,
        projectId,
        title: req.title,
        brief: req.brief,
        assignee: req.assignee,
        state: "queued",
        createdBy: by.who,
        ...(by.sessionId ? { sessionId: by.sessionId } : {}),
        ...(by.correlationId ? { correlationId: by.correlationId } : {}),
        createdAt: nowTimestamp(this.now()),
      };
      f.tasks.push(t);
      f.log.push(this.entry(by.who, `assigned "${t.title}" to ${t.assignee}`, t.id));
      return t;
    });
    this.pump(projectId);
    return task;
  }

  async cancel(projectId: ProjectId, taskId: TaskId, by: string): Promise<Task> {
    const t = await this.mutate(projectId, (f) => {
      const t = f.tasks.find((x) => x.id === taskId);
      if (!t) throw new HttpError(404, "not_found", "task not found");
      if (!(OPEN_TASK_STATES as readonly string[]).includes(t.state)) throw new HttpError(409, "conflict", `task is already ${t.state}`);
      if (t.state === "queued") {
        t.state = "cancelled";
        t.finishedAt = nowTimestamp(this.now());
      }
      f.log.push(this.entry(by, `cancelled "${t.title}"`, t.id));
      return { ...t };
    });
    // A running task stops through its run; the run records the outcome.
    this.running.get(taskId)?.abort();
    return t;
  }

  /** At startup: a task that was running when Commander stopped is never re-run by itself. */
  async recover(): Promise<void> {
    for (const p of await this.d.store.listProjects()) {
      const f = await this.read(p.id);
      if (!f.tasks.some((t) => t.state === "running")) {
        if (f.tasks.some((t) => t.state === "queued")) this.pump(p.id);
        continue;
      }
      await this.mutate(p.id, (f) => {
        for (const t of f.tasks.filter((x) => x.state === "running")) {
          t.state = "interrupted";
          t.finishedAt = nowTimestamp(this.now());
          t.error = "Commander restarted while this task ran; it was not run again. Check the work location before assigning it again.";
          f.log.push(this.entry("commander", `"${t.title}" (${t.assignee}) was interrupted by a restart`, t.id));
        }
      });
      this.pump(p.id);
    }
  }

  /** Starts the next queued task of every idle member, within the global limit. */
  pump(projectId: ProjectId): void {
    void this.pumpUnsafe(projectId).catch(() => undefined);
  }

  private pumping = Promise.resolve();
  private pumpUnsafe(projectId: ProjectId): Promise<void> {
    // One pump at a time, so two finishing tasks never start the same next one.
    this.pumping = this.pumping.then(async () => {
      const f = await this.read(projectId);
      const busy = new Set(f.tasks.filter((t) => t.state === "running").map((t) => t.assignee));
      for (const t of f.tasks) {
        if (this.running.size >= MAX_RUNNING) return;
        if (t.state !== "queued" || busy.has(t.assignee)) continue;
        busy.add(t.assignee);
        await this.start(projectId, t.id);
      }
    }).catch(() => undefined);
    return this.pumping;
  }

  private async finish(projectId: ProjectId, taskId: TaskId, patch: Partial<Task>, log: string, who: string): Promise<Task | null> {
    return this.mutate(projectId, (f) => {
      const t = f.tasks.find((x) => x.id === taskId);
      if (!t) return null;
      Object.assign(t, patch, { finishedAt: nowTimestamp(this.now()) });
      f.log.push(this.entry(who, log, t.id));
      return { ...t };
    });
  }

  private async start(projectId: ProjectId, taskId: TaskId): Promise<void> {
    const ac = new AbortController();
    this.running.set(taskId, ac);
    let task: Task | null = null;
    try {
      task = await this.mutate(projectId, (f) => {
        const t = f.tasks.find((x) => x.id === taskId);
        if (!t || t.state !== "queued") return null;
        t.state = "running";
        t.startedAt = nowTimestamp(this.now());
        return { ...t };
      });
      if (!task) return;
      void this.run(projectId, task, ac.signal).finally(() => {
        this.running.delete(taskId);
        this.pump(projectId);
      });
    } catch {
      this.running.delete(taskId);
    } finally {
      if (!task) this.running.delete(taskId);
    }
  }

  private async run(projectId: ProjectId, task: Task, signal: AbortSignal): Promise<void> {
    const fail = async (why: string, outcome: "failed" | "refused" = "failed") => {
      await this.finish(projectId, task.id, { state: signal.aborted ? "cancelled" : "failed", error: why.slice(0, 1000) }, signal.aborted ? `"${task.title}" stopped` : `"${task.title}" failed: ${why}`, "commander");
      await this.d.audit?.({ type: "task.dispatched", outcome, projectId, detail: `${task.assignee}: ${task.title}: ${why}`.slice(0, 500) }).catch(() => undefined);
      await this.tellSession(task, `Task "${task.title}" for ${task.assignee} did not run: ${why}`);
    };
    try {
      const p = await this.d.store.getProject(projectId);
      if (!p || p.status !== "active") return void (await fail(`the project is ${p?.status ?? "gone"}`, "refused"));
      const member = (await this.d.team.settings(projectId))?.members.find((m) => m.name === task.assignee);
      if (!member) return void (await fail(`"${task.assignee}" is no longer a member of this project`, "refused"));
      const account = await this.d.accounts.get(member.accountId as AccountId).catch(() => null);
      if (!account || !MEMBER_KINDS.includes(account.kind)) return void (await fail(`the account for "${member.name}" cannot be used`, "refused"));
      let env: Record<string, string>;
      try {
        env = await this.d.accounts.envFor(providerOf(account.kind), member.accountId as AccountId);
      } catch (e) {
        return void (await fail(`the account for "${member.name}" cannot be used (${e instanceof Error ? e.message.slice(0, 200) : "unknown error"})`, "refused"));
      }
      let place: { workspace: RunWorkspace } | null;
      try {
        place = await this.d.workspace.resolve(projectId);
      } catch (e) {
        return void (await fail(e instanceof Error ? e.message.slice(0, 300) : "the work location cannot be used"));
      }
      // A member always starts its own session: it never continues the owner's existing one.
      const workspace = place ? (({ existingSession: _drop, ...w }) => w as RunWorkspace)(place.workspace) : null;
      // A key is never sent to another machine: a GLM member works on folders on this machine only.
      if (account.kind === "zai-api-key" && workspace?.kind === "ssh") return void (await fail(`"${member.name}" uses a Z.ai key, which Commander does not send to the project's server; give the task to a Claude Code member`, "refused"));
      const runner = this.runner({ member, env, workspace });
      const status = runner.status();
      if (status.state !== "ready") return void (await fail(status.reason ?? "the Claude CLI is not ready"));
      const access = workspace?.access ?? "read";
      await this.d.audit?.({ type: "task.dispatched", outcome: "succeeded", projectId, detail: `${member.name} (${account.label}, ${access}): ${task.title}`.slice(0, 500) }).catch(() => undefined);
      await this.mutate(projectId, (f) => {
        const t = f.tasks.find((x) => x.id === task.id);
        if (t) t.ranAs = { accountLabel: account.label.slice(0, 120), model: member.model, access };
        f.log.push(this.entry(member.name, `started "${task.title}" on ${account.label} (${access === "write" ? "may edit" : "read-only"})`, task.id));
      });
      const steering = (await this.d.steering?.(projectId).catch(() => "")) ?? "";
      const prompt = [
        steering,
        `[Commander: you are "${member.name}", a member account working on the project "${p.name}"${member.role ? ` (your part: ${member.role})` : ""}. The orchestrator assigned you the task below through Commander. Work only on this task. When you are done, end with a short summary: what you did, which files you changed, what is left and anything you could not verify.]`,
        `Task: ${task.title}`,
        task.brief,
      ].filter(Boolean).join("\n\n");
      const res = await runner.run({ prompt, signal, ...(workspace ? { workspace } : {}) });
      if (signal.aborted) return void (await this.finish(projectId, task.id, { state: "cancelled", ...(res.text ? { result: res.text.slice(0, RESULT_CHARS) } : {}) }, `"${task.title}" stopped`, "commander"));
      if (!res.ok) {
        await this.finish(projectId, task.id, { state: "failed", error: (res.error ?? "unknown error").slice(0, 1000), ...(res.text ? { result: res.text.slice(0, RESULT_CHARS) } : {}), ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}) }, `"${task.title}" failed: ${res.error ?? "unknown error"}`, member.name);
        await this.tellSession(task, `Task "${task.title}" for ${member.name} failed: ${res.error ?? "unknown error"}`);
        return;
      }
      const result = res.text.slice(0, RESULT_CHARS) || "(no text)";
      await this.finish(projectId, task.id, { state: "done", result, ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}), ...(res.numTurns !== undefined ? { numTurns: res.numTurns } : {}) }, `finished "${task.title}"`, member.name);
      await this.tellSession(task, `${member.name} finished "${task.title}":\n\n${result}`);
    } catch (e) {
      await fail(e instanceof Error ? e.message.slice(0, 300) : "unknown error").catch(() => undefined);
    }
  }

  /** Posts the outcome into the conversation the task came from, when it is still open. */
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

  // ---- orchestrator side ------------------------------------------------------------

  /** What the orchestrator is told about the members, and the outcomes it has not heard yet. */
  async briefFor(projectId: ProjectId): Promise<string> {
    const s = await this.d.team.settings(projectId);
    if (!s?.members.length) return "";
    const open = await this.openByMember(projectId);
    const lines = s.members.map((m) => `- ${m.name}${m.role ? `: ${m.role}` : ""} (${open.get(m.name) ?? 0} open task(s))`);
    const news = await this.mutate(projectId, (f) => {
      const out: string[] = [];
      for (const t of f.tasks) {
        if (t.reported || (OPEN_TASK_STATES as readonly string[]).includes(t.state)) continue;
        t.reported = true;
        const what = t.state === "done" ? (t.result ?? "") : (t.error ?? t.state);
        out.push(`- ${t.assignee}, "${t.title}": ${t.state}. ${plain(what, BRIEF_RESULT_CHARS)}`);
      }
      return out.slice(-10);
    });
    return [
      "[Commander team: this project has member accounts you can hand tasks to. Commander runs each task on that member's own account in this project's work location, with the same access you have, one task at a time per member, and reports the outcome back to you. Nobody needs to poll.",
      "Members:",
      ...lines,
      ...(news.length ? ["Outcomes since you last heard:", ...news] : []),
      `To assign work, end your answer with one block like this (at most ${MAX_PER_REPLY} tasks; each brief says exactly what to do, where, and what done looks like):`,
      '<commander-tasks>[{"assignee":"<member name>","title":"<short title>","brief":"<what to do>"}]</commander-tasks>',
      "Assign only work a member can finish on its own. Say in your answer what you assigned and why.]",
    ].join("\n");
  }

  /** Creates the tasks an orchestrator answer asked for; returns the answer without the block plus a short note. */
  async fromOrchestrator(projectId: ProjectId, sessionId: SessionId, correlationId: CorrelationId, text: string): Promise<{ text: string }> {
    if (!text.includes("<commander-tasks>")) return { text };
    const parsed = parseAssignments(text);
    const notes = [...parsed.errors];
    const made: string[] = [];
    for (const a of parsed.assignments.slice(0, MAX_PER_REPLY)) {
      try {
        const t = await this.create(projectId, { title: a.title || "Task", brief: a.brief, assignee: a.assignee }, { who: "orchestrator", sessionId, correlationId });
        made.push(`"${t.title}" to ${t.assignee}`);
      } catch (e) {
        notes.push(`"${a.title}" for ${a.assignee} was not created: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}`);
      }
    }
    if (parsed.assignments.length > MAX_PER_REPLY) notes.push(`only the first ${MAX_PER_REPLY} tasks were taken`);
    const note = [made.length ? `Commander assigned ${made.length} task(s): ${made.join("; ")}.` : "", ...notes].filter(Boolean).join(" ");
    return { text: [parsed.text, note ? `[${note}]` : ""].filter(Boolean).join("\n\n") };
  }
}
