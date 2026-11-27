import { z } from "zod";
import { DisplayText, Timestamp } from "./common";
import { ProjectId, SessionId } from "./ids";

/**
 * Agent Studio: the owner's team. Each agent is a role key ("advisor",
 * "orchestrator", or an owner-defined worker id) that the runtime registry
 * assigns a provider and model to. Activity is derived from the store
 * (runtime bindings and messages the agent sent), never invented.
 */

export const AgentId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export type AgentId = z.infer<typeof AgentId>;

export const AgentRoleClass = z.enum(["advisor", "orchestrator", "worker"]);
export type AgentRoleClass = z.infer<typeof AgentRoleClass>;

export const AgentDefinition = z.strictObject({
  id: AgentId,
  name: DisplayText(80),
  description: z.string().max(500).default(""),
  /** Workers only: how this team member works, given to it as its system prompt when the orchestrator delegates to it. */
  instructions: z.string().max(8000).default(""),
  roleClass: AgentRoleClass,
  /** Built-in agents (advisor, orchestrator) cannot be deleted. */
  builtIn: z.boolean(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type AgentDefinition = z.infer<typeof AgentDefinition>;

export const CreateAgentRequest = z.strictObject({
  id: AgentId,
  name: DisplayText(80),
  description: z.string().max(500).default(""),
  instructions: z.string().max(8000).default(""),
});
export const UpdateAgentRequest = z.strictObject({
  name: DisplayText(80).optional(),
  description: z.string().max(500).optional(),
  instructions: z.string().max(8000).optional(),
});

/** Where an agent is (or was) working: one platform session it is bound to or wrote in. */
export const AgentPlacement = z.strictObject({
  projectId: ProjectId,
  projectName: z.string(),
  sessionId: SessionId,
  sessionTitle: z.string(),
  sessionStatus: z.string(),
  /** A request is running in this session right now. */
  busy: z.boolean(),
  /** Native runtime session bound to it, when there is one. */
  binding: z.strictObject({ runtime: z.string(), nativeSessionId: z.string(), state: z.string(), boundAt: Timestamp }).nullable(),
  lastMessage: z.strictObject({ at: Timestamp, kind: z.string(), state: z.string(), preview: z.string() }).nullable(),
  messagesSent: z.int().min(0),
});
export type AgentPlacement = z.infer<typeof AgentPlacement>;

export const AgentView = z.strictObject({
  agent: AgentDefinition,
  /** Provider and model filling this role; source "assignment" = chosen in Agent Studio, "default" = server configuration. */
  runtime: z.strictObject({ providerId: z.string(), model: z.string().nullable(), source: z.enum(["assignment", "default", "none"]) }),
  /** Adapter state for roles Commander dispatches to; a worker is ready when the orchestrator can delegate to it. */
  state: z.strictObject({ state: z.enum(["ready", "not_configured", "not_connected"]), detail: z.string().optional(), model: z.string().optional() }),
  placements: z.array(AgentPlacement),
  lastActiveAt: Timestamp.nullable(),
});
export type AgentView = z.infer<typeof AgentView>;

export const AgentActivityItem = z.strictObject({
  at: Timestamp,
  projectId: ProjectId,
  projectName: z.string(),
  sessionId: SessionId,
  sessionTitle: z.string(),
  kind: z.string(),
  state: z.string(),
  to: z.array(z.string()),
  text: z.string(),
});
export type AgentActivityItem = z.infer<typeof AgentActivityItem>;

/**
 * An agent defined in the project's own files (`.claude/agents/*.md`), read from the last
 * brain import. Read-only: Commander never edits the file. `roleKey` is the stable key the
 * runtime registry stores this agent's provider/model choice under.
 */
export const ProjectAgent = z.strictObject({
  roleKey: AgentId,
  docId: z.string(),
  path: z.string(),
  name: z.string().max(120),
  description: z.string().max(1000),
  /** `model:` from the file's frontmatter, as written (e.g. "sonnet", "inherit"). */
  declaredModel: z.string().max(120).nullable(),
  tools: z.array(z.string().max(120)).max(64),
  /** `skills:` from the frontmatter: the project's own skills this agent loads. */
  skills: z.array(z.string().max(120)).max(64).optional(),
  /** `effort:` from the frontmatter, as written. */
  effort: z.string().max(40).optional(),
  runtime: z.strictObject({ providerId: z.string(), model: z.string().nullable(), source: z.enum(["assignment", "file", "none"]) }),
  /** Name the orchestrator delegates to. */
  subagent: z.string(),
  /** Whether the orchestrator can run it with the current choice. */
  runnable: z.boolean(),
  notRunnableReason: z.string().optional(),
  /** Last time the orchestrator delegated to it, from the session log. */
  lastUsed: z.strictObject({ at: Timestamp, sessionId: SessionId, sessionTitle: z.string(), preview: z.string() }).nullable().optional(),
  uses: z.int().min(0).optional(),
});
export type ProjectAgent = z.infer<typeof ProjectAgent>;

export const ProjectAgentsView = z.strictObject({
  /** When the project files were last imported; null = never imported. */
  importedAt: Timestamp.nullable(),
  commit: z.string().nullable(),
  agents: z.array(ProjectAgent),
});
export type ProjectAgentsView = z.infer<typeof ProjectAgentsView>;
