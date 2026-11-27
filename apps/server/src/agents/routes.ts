import { type AgentActivityItem, type AgentDefinition, AgentId, type AgentPlacement, type AgentView, CreateAgentRequest, type Message, ProjectId, type Session, UpdateAgentRequest } from "@aicommander/contracts";
import { ACTORS, type Advisor, type Orchestrator, type RoleAssignment, type RuntimeLookup } from "@aicommander/relay";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../app";
import { fromStore, HttpError } from "../http/errors";
import { listProjectAgents } from "./project-agents";
import { AgentRegistry } from "./registry";
import { workerState, workerSubagentName } from "./workers";

/*
 * Agent Studio API (owner only).
 *
 * GET    /api/agents                 the team: each agent, the runtime filling it, its state, and where it works
 * GET    /api/agents/:id/activity    the agent's most recent messages across projects
 * POST   /api/agents                 add a worker
 * PATCH  /api/agents/:id             rename / describe
 * DELETE /api/agents/:id             remove a worker (built-ins stay)
 * GET    /api/projects/:pid/agents   agents defined in the project's own files (.claude/agents), from the last import
 *
 * Changing an agent's provider or model is PUT /api/runtimes/assignments/:id
 * on the runtime registry; this module only reads that choice.
 *
 * Everything here is derived from the store: runtime bindings on sessions and
 * messages the agent sent. Nothing is estimated.
 */

export interface AgentDeps {
  /** The relay's advisor/orchestrator adapters, when the relay is enabled. */
  runtimes?: { advisor: Advisor; orchestrator: Orchestrator } | undefined;
  /** Runtime registry lookup; absent until the registry is configured. */
  lookup?: RuntimeLookup | undefined;
}

/** Runtime binding names and sender ids that belong to each built-in role. */
const ROLE_IDENTITY: Record<string, { senders: string[]; bindings: string[] }> = {
  advisor: { senders: [ACTORS.advisor.id], bindings: ["claude-advisor", "codex", "openai"] },
  orchestrator: { senders: [ACTORS.orchestrator.id], bindings: ["claude-code", "claude-api"] },
};
const identityOf = (a: AgentDefinition) => ROLE_IDENTITY[a.id] ?? { senders: [`worker:${a.id}`], bindings: [`worker-${a.id}`] };

const MAX_SESSIONS_SCANNED = 60;
const preview = (m: Message) => (m.content.type === "text" ? m.content.text : `[${m.content.type}]`).replace(/\s+/g, " ").slice(0, 200);

export function registerAgents(app: FastifyInstance, ctx: AppContext, deps: AgentDeps & { registry?: AgentRegistry } = {}): AgentRegistry {
  const registry = deps.registry ?? AgentRegistry.forDataRoot(ctx.config.dataRoot);
  const owner = (req: FastifyRequest) => ctx.requireScope(req, "admin");
  const idParam = (req: FastifyRequest) => {
    const id = AgentId.safeParse((req.params as { id?: string }).id);
    if (!id.success) throw new HttpError(400, "invalid_input", "invalid agent id");
    return id.data;
  };

  /** Recent sessions across projects, newest first, with their project. */
  async function recentSessions() {
    const out: { projectName: string; session: Session }[] = [];
    for (const p of await ctx.store.listProjects()) {
      for (const s of await ctx.store.listSessions(p.id)) out.push({ projectName: p.name, session: s });
    }
    out.sort((a, b) => (b.session.lastMessageAt ?? b.session.updatedAt).localeCompare(a.session.lastMessageAt ?? a.session.updatedAt));
    return out.slice(0, MAX_SESSIONS_SCANNED);
  }

  async function runtimeOf(a: AgentDefinition): Promise<AgentView["runtime"]> {
    let chosen: RoleAssignment | null = null;
    try {
      chosen = (await deps.lookup?.assignmentFor(a.id)) ?? null;
    } catch {
      /* registry unreadable: report the default */
    }
    if (chosen) return { providerId: chosen.providerId, model: chosen.model, source: "assignment" };
    const sw = a.id === "advisor" ? deps.runtimes?.advisor : a.id === "orchestrator" ? deps.runtimes?.orchestrator : undefined;
    // The configured default, not whatever the last exchange used (that lags a just-cleared choice).
    const fallback = (sw as { defaultAssignment?: RoleAssignment } | undefined)?.defaultAssignment;
    if (fallback) return { providerId: fallback.providerId, model: fallback.model, source: "default" };
    return { providerId: "", model: null, source: "none" };
  }

  async function stateOf(a: AgentDefinition): Promise<AgentView["state"]> {
    const adapter = a.id === "advisor" ? deps.runtimes?.advisor : a.id === "orchestrator" ? deps.runtimes?.orchestrator : undefined;
    if (!deps.runtimes) return { state: "not_configured", detail: "The advisor relay is off (AICOMMANDER_ADVISOR)." };
    if (a.roleClass === "worker") {
      // A worker is a delegate of the orchestrator: ready when the orchestrator can hand it work.
      const w = await workerState(deps.lookup, a);
      return w.runnable ? { state: "ready", detail: "The orchestrator can hand this team member work in any project." } : { state: "not_connected", detail: w.reason };
    }
    if (!adapter) return { state: "not_configured", detail: "The advisor relay is off (AICOMMANDER_ADVISOR)." };
    // Resolve the current choice so the state matches what the next message would use.
    const current = (await adapter.resolve?.().catch(() => undefined)) ?? adapter;
    const s = current.status();
    return s.state === "ready" ? { state: "ready", ...(s.model ? { model: s.model } : {}) } : { state: "not_configured", detail: s.reason ?? s.state };
  }

  async function placementsOf(a: AgentDefinition, sessions: Awaited<ReturnType<typeof recentSessions>>): Promise<AgentPlacement[]> {
    const id = identityOf(a);
    const out: AgentPlacement[] = [];
    for (const { projectName, session } of sessions) {
      // Account-specific runtimes are "<runtime>-acc-<id>" (one native session namespace per account).
      const binding = session.runtimeBindings.filter((b) => id.bindings.some((n) => b.runtime === n || b.runtime.startsWith(`${n}-acc-`))).at(-1) ?? null;
      // Busy is per role: the relay knows whether the advisor is thinking or an orchestrator hop is running.
      const inExchange = a.roleClass !== "worker" && (ctx.relay?.isRunning(session.id) ?? false);
      const busy = inExchange && ctx.relay?.activeRole(session.id) === a.id;
      const participant = session.participants.some((p) => id.senders.includes(p.id));
      const worker = a.roleClass === "worker";
      // A worker shows up where the orchestrator delegated to it (recorded on the orchestrator's reply).
      if (!worker && !binding && !participant && !inExchange) continue;
      const delegatedTo = workerSubagentName(a.id);
      const mine = (await ctx.store.listMessages(session.projectId, session.id)).filter((m) =>
        worker ? m.sender.id === ACTORS.orchestrator.id && m.resourceRefs.some((r) => r.system === "agent" && r.id === delegatedTo) : id.senders.includes(m.sender.id),
      );
      if (!binding && mine.length === 0 && !inExchange) continue;
      const last = mine.at(-1);
      out.push({
        projectId: session.projectId,
        projectName,
        sessionId: session.id,
        sessionTitle: session.title,
        sessionStatus: session.status,
        busy,
        binding: binding ? { runtime: binding.runtime, nativeSessionId: binding.nativeSessionId, state: binding.state, boundAt: binding.boundAt } : null,
        lastMessage: last ? { at: last.timestamp, kind: last.kind, state: last.deliveryState, preview: preview(last) } : null,
        messagesSent: mine.length,
      });
    }
    return out;
  }

  app.get("/api/agents", async (req) => {
    owner(req);
    const sessions = await recentSessions();
    const views: AgentView[] = [];
    for (const a of await registry.list()) {
      const placements = await placementsOf(a, sessions);
      const lastActiveAt = placements.map((p) => p.lastMessage?.at ?? p.binding?.boundAt).filter((t): t is string => !!t).sort().at(-1) ?? null;
      views.push({ agent: a, runtime: await runtimeOf(a), state: await stateOf(a), placements, lastActiveAt });
    }
    return fromStore(views);
  });

  app.get("/api/agents/:id/activity", async (req) => {
    owner(req);
    const a = await registry.get(idParam(req));
    if (!a) throw new HttpError(404, "not_found", "agent not found");
    const id = identityOf(a);
    const items: AgentActivityItem[] = [];
    for (const { projectName, session } of await recentSessions()) {
      for (const m of await ctx.store.listMessages(session.projectId, session.id)) {
        const delegated = a.roleClass === "worker" && m.sender.id === ACTORS.orchestrator.id && m.resourceRefs.some((r) => r.system === "agent" && r.id === workerSubagentName(a.id));
        if (!delegated && !id.senders.includes(m.sender.id)) continue;
        items.push({ at: m.timestamp, projectId: session.projectId, projectName, sessionId: session.id, sessionTitle: session.title, kind: m.kind, state: m.deliveryState, to: m.recipients.map((r) => r.displayName ?? r.id), text: preview(m) });
      }
    }
    items.sort((x, y) => y.at.localeCompare(x.at));
    return fromStore(items.slice(0, 50));
  });

  app.get("/api/projects/:pid/agents", async (req) => {
    owner(req);
    const pid = ProjectId.safeParse((req.params as { pid?: string }).pid);
    if (!pid.success) throw new HttpError(400, "invalid_input", "invalid project id");
    if (!(await ctx.store.getProject(pid.data))) throw new HttpError(404, "not_found", "project not found");
    const { view } = await listProjectAgents(ctx.brain, deps.lookup, pid.data);
    // What each one worked on: orchestrator replies that record a delegation to it.
    const used = new Map<string, { at: string; sessionId: Session["id"]; sessionTitle: string; preview: string; n: number }>();
    for (const session of await ctx.store.listSessions(pid.data)) {
      for (const m of await ctx.store.listMessages(pid.data, session.id)) {
        if (m.sender.id !== ACTORS.orchestrator.id) continue;
        for (const r of m.resourceRefs.filter((x) => x.system === "agent")) {
          const u = used.get(r.id);
          if (!u || u.at < m.timestamp) used.set(r.id, { at: m.timestamp, sessionId: session.id, sessionTitle: session.title, preview: preview(m), n: (u?.n ?? 0) + 1 });
          else u.n++;
        }
      }
    }
    for (const a of view.agents) {
      const u = used.get(a.subagent);
      a.lastUsed = u ? { at: u.at, sessionId: u.sessionId, sessionTitle: u.sessionTitle, preview: u.preview } : null;
      a.uses = u?.n ?? 0;
    }
    return fromStore(view);
  });

  app.post("/api/agents", async (req, reply) => {
    owner(req);
    const a = await registry.create(CreateAgentRequest.parse(req.body));
    return reply.status(201).send(a);
  });

  app.patch("/api/agents/:id", async (req) => {
    owner(req);
    return registry.update(idParam(req), UpdateAgentRequest.parse(req.body));
  });

  app.delete("/api/agents/:id", async (req, reply) => {
    owner(req);
    await registry.remove(idParam(req));
    return reply.status(204).send();
  });

  return registry;
}
