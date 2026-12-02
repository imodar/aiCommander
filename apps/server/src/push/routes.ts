import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app";
import { HttpError } from "../http/errors";
import type { PushService } from "./service";

/*
 * Owner notifications on this device (Web Push). Owner only. The device's service worker reads
 * GET /api/push/summary (signed in, same origin) to know what to show; nothing else is in a push.
 */
export function registerPush(app: FastifyInstance, ctx: AppContext, push: PushService): void {
  const owner = (req: FastifyRequest) => {
    const p = ctx.requireScope(req, "admin");
    if (p.actor.kind !== "owner") throw new HttpError(403, "forbidden", "owner only");
    return p;
  };

  app.get("/api/push/config", async (req) => {
    owner(req);
    return push.config();
  });

  app.post("/api/push/subscriptions", async (req) => {
    owner(req);
    const b = z.strictObject({ endpoint: z.string().min(1).max(1000), label: z.string().max(80).default("device"), keys: z.record(z.string(), z.string().max(200)).optional() }).parse(req.body ?? {});
    return push.subscribe(b.endpoint, b.label);
  });

  app.delete("/api/push/subscriptions/:id", async (req, reply) => {
    owner(req);
    const id = (req.params as { id: string }).id;
    if (!/^ps_[0-9a-f]{16}$/.test(id)) throw new HttpError(400, "invalid_input", "invalid device id");
    if (!(await push.unsubscribe({ id }))) throw new HttpError(404, "not_found", "no such device");
    return reply.status(204).send();
  });

  /** The device's own subscription goes away when it turns notifications off (by its endpoint). */
  app.post("/api/push/unsubscribe", async (req, reply) => {
    owner(req);
    const b = z.strictObject({ endpoint: z.string().min(1).max(1000) }).parse(req.body ?? {});
    await push.unsubscribe({ endpoint: b.endpoint });
    return reply.status(204).send();
  });

  app.post("/api/push/test", async (req) => {
    owner(req);
    return { devices: await push.notifyNow({ title: "Commander notifications work", body: "You will hear here when an agent answers you or an advisor, or a message is stuck.", url: "/" }) };
  });

  app.get("/api/push/summary", async (req) => {
    owner(req);
    return { events: push.summary() };
  });
}
