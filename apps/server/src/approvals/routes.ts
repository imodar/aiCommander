import { ApprovalId, ConsumeApprovalRequest, CreateApprovalRequest, DecideApprovalRequest, nowTimestamp, ProjectId } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app";
import { canAccessProject } from "../auth/principals";
import { HttpError } from "../http/errors";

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
    const a = await svc.create(pid, parse(CreateApprovalRequest, req.body), p.actor);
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
    try {
      return await svc.consume(pid, aid!, parse(ConsumeApprovalRequest, req.body), p.actor);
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
}
