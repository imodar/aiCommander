import { CreateSteeringDocRequest, ProjectId, SteeringDocId, UpdateSteeringDocRequest } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../app";
import { canAccessProject } from "../auth/principals";
import { fromStore, HttpError } from "../http/errors";

/*
 * Project steering API, owner only: these are the owner's own notes, and a document that is
 * not shared with the agents is for the owner's eyes alone. Agents get the shared ones through
 * the relay, never through this API.
 *
 * GET    /api/projects/:pid/steering            documents + what the agents receive
 * GET    /api/projects/:pid/steering/:docId     one document
 * POST   /api/projects/:pid/steering            new document
 * PUT    /api/projects/:pid/steering/:docId     edit (title, kind, text, share with agents)
 * DELETE /api/projects/:pid/steering/:docId     remove (built-ins stay)
 */
export function registerSteering(app: FastifyInstance, ctx: AppContext): void {
  const pidOf = (req: FastifyRequest) => {
    const pid = ProjectId.safeParse((req.params as { pid?: string }).pid);
    if (!pid.success) throw new HttpError(400, "invalid_input", "invalid project id");
    if (!req.principal || !canAccessProject(req.principal, pid.data)) throw new HttpError(404, "not_found", "project not found");
    return pid.data;
  };
  const docOf = (req: FastifyRequest) => {
    const id = SteeringDocId.safeParse((req.params as { docId?: string }).docId);
    if (!id.success) throw new HttpError(400, "invalid_input", "invalid steering document id");
    return id.data;
  };
  const project = async (req: FastifyRequest) => {
    const pid = pidOf(req);
    if (!(await ctx.store.getProject(pid))) throw new HttpError(404, "not_found", "project not found");
    return pid;
  };

  app.get("/api/projects/:pid/steering", async (req) => {
    ctx.requireScope(req, "admin");
    return fromStore(await ctx.steering.view(await project(req)));
  });

  app.get("/api/projects/:pid/steering/:docId", async (req) => {
    ctx.requireScope(req, "admin");
    const doc = await ctx.steering.get(await project(req), docOf(req));
    if (!doc) throw new HttpError(404, "not_found", "steering document not found");
    return fromStore(doc);
  });

  const audit = (req: FastifyRequest, pid: ProjectId, detail: string) =>
    ctx.security.record({ type: "steering.changed", outcome: "succeeded", ...(req.principal ? { actor: req.principal.actor } : {}), ip: req.ip, projectId: pid, detail }).catch((err: unknown) => req.log.error({ err }, "security log write failed"));

  app.post("/api/projects/:pid/steering", async (req, reply) => {
    const p = ctx.requireScope(req, "admin");
    const body = CreateSteeringDocRequest.parse(req.body);
    const pid = await project(req);
    const doc = await ctx.steering.create(pid, body, p.actor.displayName ?? p.actor.id);
    await audit(req, pid, `created "${doc.meta.title}" (${doc.meta.kind}${doc.meta.shareWithAgents ? ", shared with agents" : ""})`);
    return reply.status(201).send(doc);
  });

  app.put("/api/projects/:pid/steering/:docId", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const body = UpdateSteeringDocRequest.parse(req.body);
    const pid = await project(req);
    const doc = await ctx.steering.update(pid, docOf(req), body, p.actor.displayName ?? p.actor.id);
    await audit(req, pid, `edited "${doc.meta.title}" (${doc.meta.bytes} bytes${doc.meta.shareWithAgents ? ", shared with agents" : ", not shared"})`);
    return doc;
  });

  app.delete("/api/projects/:pid/steering/:docId", async (req, reply) => {
    ctx.requireScope(req, "admin");
    const pid = await project(req);
    const id = docOf(req);
    await ctx.steering.remove(pid, id);
    await audit(req, pid, `removed ${id}`);
    return reply.status(204).send();
  });
}
