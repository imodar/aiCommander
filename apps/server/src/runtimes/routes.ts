import { nowTimestamp, ProviderId, SetAssignmentRequest } from "@aicommander/contracts";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "../app";
import { HttpError } from "../http/errors";

/** Owner-only: which runtimes exist on this host, their health, and who fills which role. */
export function registerRuntimeRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/api/runtimes", async (req) => {
    ctx.requireScope(req, "admin");
    return { data: await ctx.runtimes.list(), source: "adapter:host", observedAt: nowTimestamp(), freshness: "fresh", confidence: "reported", capability: "supported", errors: [] };
  });

  app.post("/api/runtimes/:providerId/test", async (req) => {
    ctx.requireScope(req, "admin");
    const id = ProviderId.safeParse((req.params as { providerId?: string }).providerId);
    if (!id.success) throw new HttpError(404, "not_found", "unknown provider");
    const health = await ctx.runtimes.check(id.data);
    req.log.info({ audit: "runtime.tested", providerId: id.data, state: health.state }, "runtime health checked");
    return health;
  });

  app.put("/api/runtimes/assignments/:role", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const role = (req.params as { role: string }).role;
    const body = SetAssignmentRequest.safeParse(req.body ?? {});
    if (!body.success) throw new HttpError(400, "invalid_input", "body must be {providerId, model}");
    const a = await ctx.runtimes.assign(role, body.data);
    req.log.info({ audit: "runtime.assigned", role, providerId: a.providerId, model: a.model, by: p.actor.id }, "runtime assigned");
    ctx.ownerEvents.emit({ type: "runtimes.changed", role });
    return a;
  });

  app.delete("/api/runtimes/assignments/:role", async (req, reply) => {
    const p = ctx.requireScope(req, "admin");
    const role = (req.params as { role: string }).role;
    await ctx.runtimes.unassign(role);
    req.log.info({ audit: "runtime.unassigned", role, by: p.actor.id }, "runtime unassigned");
    ctx.ownerEvents.emit({ type: "runtimes.changed", role });
    return reply.status(204).send();
  });
}
