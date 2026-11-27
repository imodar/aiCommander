import { ApprovalId, ConsumeApprovalRequest, CreateApprovalRequest, DecideApprovalRequest, nowTimestamp, ProjectId } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app";
import { canAccessProject } from "../auth/principals";
import { HttpError } from "../http/errors";
import { isGitHubAction, validateGitHubRequest } from "../github/executor";

const ResultRequest = z.strictObject({ outcome: z.enum(["succeeded", "failed", "unknown"]), detail: z.string().max(2000).optional() });

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new HttpError(400, "invalid_input", r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

export function registerApprovalRoutes(app: FastifyInstance, ctx: AppContext): void {
  const svc = ctx.approvals;
  const ids = (req: FastifyRequest) => {
    const p = req.params as { pid?: string; aid?: string };
    const pid = ProjectId.safeParse(p.pid);
    if (!pid.success) throw new HttpError(400, "invalid_input", "invalid project id");
    if (!req.principal || !canAccessProject(req.principal, pid.data)) throw new HttpError(404, "not_found", "project not found");
    if (p.aid === undefined) return { pid: pid.data, aid: undefined };
    const aid = ApprovalId.safeParse(p.aid);
    if (!aid.success) throw new HttpError(400, "invalid_input", "invalid approval id");
    return { pid: pid.data, aid: aid.data };
  };
  const observed = <T>(data: T) => ({ data, source: "filestore", observedAt: nowTimestamp(), freshness: "live", confidence: "verified", capability: "supported", errors: [] });
  const changed = (projectId: string) => ctx.ownerEvents.emit({ type: "approvals.changed", projectId });

  app.get("/api/approvals/summary", async (req) => {
    const p = ctx.requireScope(req, "read");
    const byProject: Record<string, number> = {};
    let pending = 0;
    for (const proj of await ctx.store.listProjects()) {
      if (!canAccessProject(p, proj.id)) continue;
      const n = await svc.pendingCount(proj.id);
      if (n) byProject[proj.id] = n;
      pending += n;
    }
    return observed({ pending, byProject });
  });

  app.get("/api/projects/:pid/approvals", async (req) => {
    ctx.requireScope(req, "read");
    const { pid } = ids(req);
    if (!(await ctx.store.getProject(pid))) throw new HttpError(404, "not_found", "project not found");
    return observed(await svc.list(pid));
  });

  app.get("/api/projects/:pid/approvals/:aid", async (req) => {
    ctx.requireScope(req, "read");
    const { pid, aid } = ids(req);
    return observed(await svc.get(pid, aid!));
  });

  app.post("/api/projects/:pid/approvals", async (req, reply) => {
    const p = ctx.requireScope(req, "write");
    const { pid } = ids(req);
    const body = parse(CreateApprovalRequest, req.body);
    if (isGitHubAction(body.action) || body.action.startsWith("github.pr.")) {
      // The executable GitHub actions (namespace github.pr.*) are checked up front, so the owner only ever approves a well-formed write on this project's repository.
      const project = await ctx.store.getProject(pid);
      if (!project) throw new HttpError(404, "not_found", "project not found");
      validateGitHubRequest((await ctx.githubBindings.resolve(project))?.repo ?? null, body.action, body.target, body.args, body.revision);
    }
    const a = await svc.create(pid, body, p.actor);
    changed(pid);
    return reply.status(201).send(a);
  });

  app.post("/api/projects/:pid/approvals/:aid/decision", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const { pid, aid } = ids(req);
    const a = await svc.decide(pid, aid!, parse(DecideApprovalRequest, req.body), p.actor);
    changed(pid);
    return a;
  });

  app.post("/api/projects/:pid/approvals/:aid/consume", async (req) => {
    const p = ctx.requireScope(req, "write");
    const { pid, aid } = ids(req);
    const body = parse(ConsumeApprovalRequest, req.body);
    if (isGitHubAction(body.action)) throw new HttpError(409, "conflict", "GitHub actions run through POST .../execute, which writes to GitHub itself");
    try {
      return await svc.consume(pid, aid!, body, p.actor);
    } finally {
      changed(pid);
      ctx.bus.notify(pid); // the operation intent is in the project stream
    }
  });

  app.post("/api/projects/:pid/approvals/:aid/result", async (req) => {
    const p = ctx.requireScope(req, "write");
    const { pid, aid } = ids(req);
    const body = parse(ResultRequest, req.body);
    const a = await svc.result(pid, aid!, body.outcome, p.actor, body.detail);
    changed(pid);
    ctx.bus.notify(pid);
    return a;
  });

  /** Runs an approved GitHub action (merge, comment, open PR). Requester or owner; exactly once. */
  app.post("/api/projects/:pid/approvals/:aid/execute", async (req) => {
    const p = ctx.requireScope(req, "write");
    const { pid, aid } = ids(req);
    const project = await ctx.store.getProject(pid);
    if (!project) throw new HttpError(404, "not_found", "project not found");
    try {
      const r = await ctx.githubExec.execute(pid, project, aid!, p.actor);
      req.log.info({ audit: "github.write", projectId: pid, approvalId: aid, action: r.approval.action, target: r.approval.target, outcome: r.outcome, by: p.actor.id }, "approved GitHub write");
      ctx.ownerEvents.emit({ type: "github.changed" });
      return r;
    } finally {
      changed(pid);
      ctx.bus.notify(pid);
    }
  });
}
