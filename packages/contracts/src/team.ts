import { z } from "zod";
import { AccountId } from "./accounts";
import { DisplayText, Timestamp } from "./common";
import { CorrelationId, ProjectId, SessionId } from "./ids";

/**
 * A project's team: which agents the orchestrator may hand work to, and which
 * named accounts work on the project.
 *
 * Agents come from exactly one place per project (the owner chooses):
 * - "none": the orchestrator works alone.
 * - "central": the central library kept in Commander (`system/central-agents/`)
 *   plus the owner's Agent Studio team members. These are steering, so they
 *   live in Commander, never in a project's code.
 * - "project": the agents in the project's own `.claude/agents` files, read
 *   from its last import. Commander never edits those files.
 * Commander starts every Claude Code run with no settings sources, so a
 * project's own agents folder is never loaded behind the owner's back: only
 * the chosen set is passed to the CLI.
 *
 * Members are named accounts (a Claude Code sign-in from Accounts & Keys). The
 * orchestrator assigns a task to a member by name; Commander runs it on that
 * member's account in the project's work location and keeps the result, the
 * task's state and one shared log for the project. Nothing polls.
 */

export const AgentsMode = z.enum(["none", "central", "project"]);
export type AgentsMode = z.infer<typeof AgentsMode>;

/** A member's name: what the orchestrator calls it and what it is told it is. */
export const MemberName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "lowercase letters, digits and dashes, starting with a letter");
export type MemberName = z.infer<typeof MemberName>;

/** A Claude alias or id, or a provider/model slug (OpenRouter: "openai/gpt-5"). */
const ModelName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:\/\[\]-]{0,99}$/);

export const TeamMember = z.strictObject({
  name: MemberName,
  accountId: AccountId,
  /** Claude model alias or id; null = the CLI's default. */
  model: ModelName.nullable(),
  /** What this member is for, told to the orchestrator (e.g. "backend and database"). */
  role: z.string().max(200).regex(/^[^\x00-\x1f\x7f]*$/).default(""),
  /**
   * How many of its tasks may run at once (each its own session on the same account), e.g. a
   * provider's concurrency limit. Tasks that may edit files always run one at a time, so two
   * sessions never write the same folder at once.
   */
  parallel: z.int().min(1).max(20).default(1),
});
export type TeamMember = z.infer<typeof TeamMember>;

/** `projects/<id>/settings/team.json`. */
export const ProjectTeamSettings = z.strictObject({
  version: z.literal(1),
  /** Absent = not chosen yet (projects from before this setting). */
  agents: z
    .strictObject({
      mode: AgentsMode,
      /** Number of project agents found when the owner chose; a new import with more asks again. */
      projectAgentsSeen: z.int().min(0),
      decidedAt: Timestamp,
      decidedBy: z.string().max(120),
    })
    .optional(),
  members: z.array(TeamMember).max(8),
  updatedAt: Timestamp,
  updatedBy: z.string().max(120),
});
export type ProjectTeamSettings = z.infer<typeof ProjectTeamSettings>;

export const SetAgentsModeRequest = z.strictObject({ mode: AgentsMode });
export type SetAgentsModeRequest = z.infer<typeof SetAgentsModeRequest>;

export const SetMembersRequest = z.strictObject({ members: z.array(TeamMember).max(8) });
export type SetMembersRequest = z.infer<typeof SetMembersRequest>;

export const TeamMemberView = TeamMember.extend({
  account: z.strictObject({ label: z.string(), kind: z.string(), state: z.string() }).nullable(),
  /** Whether Commander can run a task for this member now. */
  usable: z.boolean(),
  reason: z.string().optional(),
  /** Tasks queued or running for it. */
  open: z.int().min(0),
});
export type TeamMemberView = z.infer<typeof TeamMemberView>;

export const ProjectTeamView = z.strictObject({
  agents: z.strictObject({
    /** The owner's choice; null = not chosen yet. */
    mode: AgentsMode.nullable(),
    /**
     * What runs now. Before a choice, a project keeps the earlier behaviour: the
     * owner's team members plus the project's own agents ("legacy").
     */
    effective: z.enum(["none", "central", "project", "legacy"]),
    projectAgentsFound: z.int().min(0),
    centralAgents: z.int().min(0),
    /** The project's files have agents the owner has not decided about yet. */
    needsChoice: z.boolean(),
  }),
  members: z.array(TeamMemberView),
  /** Where tasks run. On a server location every member runs under that server's own sign-in. */
  workLocation: z.enum(["none", "local", "ssh", "default"]),
  note: z.string().optional(),
});
export type ProjectTeamView = z.infer<typeof ProjectTeamView>;

// ---- central agents ----------------------------------------------------------

export const CentralAgentId = z.string().regex(/^ca_[0-9a-f]{12}$/);
export type CentralAgentId = z.infer<typeof CentralAgentId>;

/** Folder-style path inside the library, e.g. "backend/db-reviewer.md". */
export const CentralAgentPath = z
  .string()
  .min(4)
  .max(240)
  .regex(/^(?:[A-Za-z0-9_][A-Za-z0-9._ -]{0,63}\/){0,7}[A-Za-z0-9_][A-Za-z0-9._ -]{0,63}\.md$/, "a relative path like folder/name.md")
  .refine((p) => !p.split("/").some((s) => s === "." || s === ".." || s.endsWith(" ")), "invalid path");
export type CentralAgentPath = z.infer<typeof CentralAgentPath>;

export const CentralAgentMeta = z.strictObject({
  id: CentralAgentId,
  path: CentralAgentPath,
  name: z.string().max(120),
  description: z.string().max(1000),
  model: z.string().max(120).nullable(),
  tools: z.array(z.string().max(120)).max(64),
  /** Where it came from, when it was copied from a project. */
  copiedFrom: z.strictObject({ projectId: ProjectId, path: z.string().max(1024) }).optional(),
  bytes: z.int().min(0),
  updatedAt: Timestamp,
});
export type CentralAgentMeta = z.infer<typeof CentralAgentMeta>;

export const CentralAgentsIndex = z.strictObject({ version: z.literal(1), agents: z.array(CentralAgentMeta).max(500) });
export type CentralAgentsIndex = z.infer<typeof CentralAgentsIndex>;

export const CentralAgentDoc = z.strictObject({ meta: CentralAgentMeta, markdown: z.string() });
export type CentralAgentDoc = z.infer<typeof CentralAgentDoc>;

export const SaveCentralAgentRequest = z.strictObject({
  path: CentralAgentPath,
  /** The agent file as Claude Code reads it: optional frontmatter (name, description, model, tools), then its instructions. */
  markdown: z.string().min(1).max(64 * 1024),
});
export type SaveCentralAgentRequest = z.infer<typeof SaveCentralAgentRequest>;

export const CopyToCentralRequest = z.strictObject({
  /** Brain document ids of the project's agents; absent = all of them. */
  docIds: z.array(z.string().max(200)).max(1000).optional(),
  /** Folder in the library to put them under, e.g. "plusintranet". */
  folder: z.string().max(120).regex(/^(?:[A-Za-z0-9_][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9_][A-Za-z0-9._-]{0,63}){0,2})?$/).default(""),
});
export type CopyToCentralRequest = z.infer<typeof CopyToCentralRequest>;

export const CopyToCentralResult = z.strictObject({ copied: z.int().min(0), replaced: z.int().min(0), skipped: z.array(z.strictObject({ path: z.string(), reason: z.string() })) });
export type CopyToCentralResult = z.infer<typeof CopyToCentralResult>;

// ---- tasks ---------------------------------------------------------------------

export const TaskId = z.string().regex(/^task_[0-9a-f]{16}$/);
export type TaskId = z.infer<typeof TaskId>;

/**
 * waiting = it was split into pieces and waits for them; when they end, the same member reviews
 * them (state goes back to queued with `reviewing`). interrupted = Commander restarted while it
 * ran; it is never re-run by itself.
 */
export const TaskState = z.enum(["queued", "running", "waiting", "done", "failed", "cancelled", "interrupted"]);
export type TaskState = z.infer<typeof TaskState>;
export const OPEN_TASK_STATES = ["queued", "running", "waiting"] as const satisfies readonly TaskState[];

export const TaskBranch = z.string().regex(/^aicommander\/task-[0-9a-f]{16}$/);

/**
 * An edit task's own copy of the project: a git worktree on its own branch, in the project's
 * work location (never the shared folder). A piece's branch starts from its parent's branch and
 * is merged into it when the pieces end; the parent reviews the result. A top-level branch is
 * only ever sent to GitHub by the owner (push, then a pull request through Approvals), or discarded.
 *
 *   ready      finished, kept for the parent's review or the owner's decision
 *   merged     a piece merged into its parent's branch (its own copy is gone)
 *   conflict   a piece that did not merge cleanly; its changes were handed to the parent to redo
 *   empty      finished without changes
 *   discarded  thrown away; nothing reached the project
 *   publishing being pushed to GitHub (a second send or a discard is refused meanwhile)
 *   pushed     the branch is on GitHub and a pull request waits for approval
 */
export const TaskWork = z.strictObject({
  branch: TaskBranch,
  /** The branch the main checkout was on when the work started (the pull request's target). */
  baseBranch: z.string().max(200).nullable(),
  baseSha: z.string().regex(/^[0-9a-f]{40}$/),
  headSha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  /** The repository's top folder and the worktree folder, in the work location. */
  root: z.string().max(1024),
  dir: z.string().max(1024),
  /** `git diff --stat` against the base, shortened. */
  changes: z.string().max(4000).optional(),
  state: z.enum(["ready", "merged", "conflict", "empty", "discarded", "publishing", "pushed"]),
  approvalId: z.string().max(64).optional(),
});
export type TaskWork = z.infer<typeof TaskWork>;

export const Task = z.strictObject({
  id: TaskId,
  projectId: ProjectId,
  title: DisplayText(200),
  brief: z.string().max(8000),
  assignee: MemberName,
  state: TaskState,
  /** "member": split off by another member's task (see parentId). */
  createdBy: z.enum(["orchestrator", "owner", "member"]),
  /** The task this one was split off from; one level deep. */
  parentId: z.string().regex(/^task_[0-9a-f]{16}$/).optional(),
  /** The conversation it came from, when the orchestrator assigned it. */
  sessionId: SessionId.optional(),
  correlationId: CorrelationId.optional(),
  createdAt: Timestamp,
  startedAt: Timestamp.optional(),
  finishedAt: Timestamp.optional(),
  result: z.string().max(24_000).optional(),
  error: z.string().max(1000).optional(),
  /** What the member's account and access were when it ran. */
  ranAs: z.strictObject({ accountLabel: z.string().max(120), model: z.string().max(120).nullable(), access: z.enum(["read", "write"]) }).optional(),
  costUsd: z.number().min(0).optional(),
  numTurns: z.int().min(0).optional(),
  /** The orchestrator has been told the outcome (in its next brief). */
  reported: z.boolean().optional(),
  /** Its pieces ended: the next run is its member reviewing them. */
  reviewing: z.boolean().optional(),
  work: TaskWork.optional(),
});
export type Task = z.infer<typeof Task>;

export const TaskLogEntry = z.strictObject({
  at: Timestamp,
  /** "owner", "orchestrator", "commander" or a member name. */
  who: z.string().max(60),
  taskId: TaskId.optional(),
  text: z.string().max(1000),
});
export type TaskLogEntry = z.infer<typeof TaskLogEntry>;

export const TasksFile = z.strictObject({ version: z.literal(1), tasks: z.array(Task).max(1000), log: z.array(TaskLogEntry).max(1000) });
export type TasksFile = z.infer<typeof TasksFile>;

export const TasksView = z.strictObject({ tasks: z.array(Task), log: z.array(TaskLogEntry) });
export type TasksView = z.infer<typeof TasksView>;

export const CreateTaskRequest = z.strictObject({
  title: DisplayText(200),
  brief: z.string().max(8000).default(""),
  assignee: MemberName,
});
export type CreateTaskRequest = z.infer<typeof CreateTaskRequest>;
