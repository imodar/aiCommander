import { CentralAgentId, CopyToCentralRequest, CreateTaskRequest, ProjectId, SaveCentralAgentRequest, SetAgentsModeRequest, SetMembersRequest, TaskId } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { z } from "zod";
import type { AppContext } from "../app";
import { fromStore, HttpError } from "../http/errors";
import { validateGitHubRequest } from "../github/executor";
import type { CentralAgents } from "./central-agents";
import type { PullRequestAsk, TaskService, TeamService } from "./service";

/*
 * Team API (owner only).
 *
 * GET    /api/central-agents                     the central library (paths, names, descriptions)
 * POST   /api/central-agents                     add an agent file {path, markdown}
 * GET    /api/central-agents/:id                 one file
 * PUT    /api/central-agents/:id                 replace it
 * DELETE /api/central-agents/:id                 remove it
 * POST   /api/projects/:pid/agents/copy-to-central   copy the project's imported agents into the library
 * GET    /api/projects/:pid/team                 agents choice, members, what runs now
 * PUT    /api/projects/:pid/team/agents          {mode: none | central | project}
 * PUT    /api/projects/:pid/team/members         {members: [{name, accountId, model, role}]}
 * GET    /api/projects/:pid/tasks                tasks (newest first) and the shared log
 * POST   /api/projects/:pid/tasks                {title, brief, assignee}
 * POST   /api/projects/:pid/tasks/:taskId/cancel
 * POST   /api/projects/:pid/tasks/:taskId/discard   throw a finished task's own copy (branch) away
 * POST   /api/projects/:pid/tasks/:taskId/publish   push its branch and ask for the pull request in Approvals
 */

export interface TeamRouteDeps {
  central: CentralAgents;
  team: TeamService;
  tasks: TaskService;
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new HttpError(400, "invalid_input", r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ").slice(0, 500));
  return r.data;
}

export function registerTeam(app: FastifyInstance, ctx: AppContext, deps: TeamRouteDeps): void {
  const owner = (req: FastifyRequest) => ctx.requireScope(req, "admin");
  const by = (req: FastifyRequest) => req.principal?.actor.id ?? "owner";
  const pidOf = (req: FastifyRequest) => {
    const r = ProjectId.safeParse((req.params as { pid?: string }).pid);
    if (!r.success) throw new HttpError(400, "invalid_input", "invalid project id");
    return r.data;
  };
  const caOf = (req: FastifyRequest) => {
    const r = CentralAgentId.safeParse((req.params as { id?: string }).id);
    if (!r.success) throw new HttpError(400, "invalid_input", "invalid agent id");
    return r.data;
  };
  const audit = (req: FastifyRequest, projectId: ProjectId | undefined, detail: string) =>
    ctx.security.record({ type: "team.changed", outcome: "succeeded", ...(req.principal ? { actor: req.principal.actor } : {}), ip: req.ip, ...(projectId ? { projectId } : {}), detail: detail.slice(0, 500) }).catch(() => undefined);
  const workLocation = async (pid: ProjectId) => {
    const w = await ctx.workspace.get(pid);
    if (!w || w.location.kind === "none") return ctx.workspace.hasDefault ? ("default" as const) : ("none" as const);
    return w.location.kind;
  };

  app.get("/api/central-agents", async (req) => {
    owner(req);
    return fromStore(await deps.central.list());
  });
  app.post("/api/central-agents", async (req, reply) => {
    owner(req);
    const doc = await deps.central.create(parse(SaveCentralAgentRequest, req.body));
    await audit(req, undefined, `central agent added: ${doc.meta.path}`);
    return reply.status(201).send(doc);
  });
  app.get("/api/central-agents/:id", async (req) => {
    owner(req);
    const doc = await deps.central.get(caOf(req));
    if (!doc) throw new HttpError(404, "not_found", "agent not found");
    return fromStore(doc);
  });
  app.put("/api/central-agents/:id", async (req) => {
    owner(req);
    const doc = await deps.central.update(caOf(req), parse(SaveCentralAgentRequest, req.body));
    await audit(req, undefined, `central agent changed: ${doc.meta.path}`);
    return doc;
  });
  app.delete("/api/central-agents/:id", async (req, reply) => {
    owner(req);
    const id = caOf(req);
    const doc = await deps.central.get(id);
    await deps.central.remove(id);
    await audit(req, undefined, `central agent removed: ${doc?.meta.path ?? id}`);
    return reply.status(204).send();
  });
  app.post("/api/projects/:pid/agents/copy-to-central", async (req) => {
    owner(req);
    const pid = pidOf(req);
    if (!(await ctx.store.getProject(pid))) throw new HttpError(404, "not_found", "project not found");
    const res = await deps.central.copyFromProject(ctx.brain, pid, parse(CopyToCentralRequest, req.body));
    await audit(req, pid, `copied ${res.copied + res.replaced} project agent(s) into the central library`);
    return res;
  });

  app.get("/api/projects/:pid/team", async (req) => {
    owner(req);
    const pid = pidOf(req);
    return fromStore(await deps.team.view(pid, await workLocation(pid), await deps.tasks.openByMember(pid)));
  });
  app.put("/api/projects/:pid/team/agents", async (req) => {
    owner(req);
    const pid = pidOf(req);
    const { mode } = parse(SetAgentsModeRequest, req.body);
    await deps.team.setMode(pid, mode, by(req));
    await audit(req, pid, `agents for this project: ${mode}`);
    return (await deps.team.view(pid, await workLocation(pid), await deps.tasks.openByMember(pid)));
  });
  app.put("/api/projects/:pid/team/members", async (req) => {
    owner(req);
    const pid = pidOf(req);
    const { members } = parse(SetMembersRequest, req.body);
    await deps.team.setMembers(pid, members, by(req));
    await audit(req, pid, `member accounts: ${members.map((m) => m.name).join(", ") || "none"}`);
    return (await deps.team.view(pid, await workLocation(pid), await deps.tasks.openByMember(pid)));
  });

  app.get("/api/projects/:pid/tasks", async (req) => {
    owner(req);
    const pid = pidOf(req);
    if (!(await ctx.store.getProject(pid))) throw new HttpError(404, "not_found", "project not found");
    return fromStore(await deps.tasks.view(pid));
  });
  app.post("/api/projects/:pid/tasks", async (req, reply) => {
    owner(req);
    const pid = pidOf(req);
    const t = await deps.tasks.create(pid, parse(CreateTaskRequest, req.body), { who: "owner" });
    return reply.status(201).send(t);
  });
  app.post("/api/projects/:pid/tasks/:taskId/cancel", async (req) => {
    owner(req);
    const pid = pidOf(req);
    const id = TaskId.safeParse((req.params as { taskId?: string }).taskId);
    if (!id.success) throw new HttpError(400, "invalid_input", "invalid task id");
    return (await deps.tasks.cancel(pid, id.data, "owner"));
  });
  const taskIdOf = (req: FastifyRequest) => {
    const id = TaskId.safeParse((req.params as { taskId?: string }).taskId);
    if (!id.success) throw new HttpError(400, "invalid_input", "invalid task id");
    return id.data;
  };
  app.post("/api/projects/:pid/tasks/:taskId/discard", async (req) => {
    owner(req);
    return deps.tasks.discard(pidOf(req), taskIdOf(req), "owner");
  });
  app.post("/api/projects/:pid/tasks/:taskId/publish", async (req) => {
    const p = owner(req);
    const pid = pidOf(req);
    const project = await ctx.store.getProject(pid);
    if (!project) throw new HttpError(404, "not_found", "project not found");
    const repo = (await ctx.githubBindings.resolve(project))?.repo ?? null;
    if (!repo) throw new HttpError(409, "conflict", "this project has no GitHub repository bound; bind one on the GitHub page first");
    const toBody = (pr: PullRequestAsk) => ({ action: "github.pr.create", target: `github:${repo}`, args: { title: pr.title, head: pr.head, base: pr.base, body: pr.body }, revision: pr.headSha, risk: "medium" as const, reason: `Open a pull request with the work of a Commander task: ${pr.title}`.slice(0, 2000), expiresInMinutes: 7 * 24 * 60 });
    const t = await deps.tasks.publish(pid, taskIdOf(req), "owner", repo, {
      check: (pr) => {
        const b = toBody(pr);
        validateGitHubRequest(repo, b.action, b.target, b.args, b.revision);
      },
      request: async (pr) => {
        const a = await ctx.approvals.create(pid, toBody(pr), p.actor);
        ctx.ownerEvents.emit({ type: "approvals.changed", projectId: pid });
        return a;
      },
    });
    return t;
  });
}
