import type { ProjectId } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app";
import { HttpError } from "../http/errors";
import { MODELS, ROUTES, type SecretaryService } from "./service";

/*
 * The owner's "Ask Commander" box. Only requests written here go through the secretary; a Claude Code
 * terminal and its composer keep sending exactly what the owner types, with nothing in between.
 */

const Ask = z.strictObject({
  text: z.string().min(1).max(16_000),
  idempotencyKey: z.string().regex(/^[\x21-\x7e]{8,128}$/),
  /** The owner picks the route by hand; absent = the secretary decides. */
  route: z.enum(ROUTES).optional(),
  model: z.enum(MODELS).optional(),
  agent: z.string().min(1).max(64).optional(),
});
const Redo = z.strictObject({ route: z.enum(ROUTES).optional(), model: z.enum(MODELS).optional(), agent: z.string().min(1).max(64).optional() });
const Settings = z.strictObject({ accountId: z.string().max(80).nullable(), model: z.enum(["haiku", "sonnet"]), maxParallel: z.number().int().min(0).max(8) });

export function registerSecretary(app: FastifyInstance, ctx: AppContext, secretary: SecretaryService, checkAccount: (id: string) => Promise<void>): void {
  const owner = (req: FastifyRequest) => {
    const p = ctx.requireScope(req, "admin");
    if (p.actor.kind !== "owner") throw new HttpError(403, "forbidden", "owner only");
    return p;
  };
  const project = async (req: FastifyRequest): Promise<ProjectId> => {
    const pid = (req.params as { pid: string }).pid as ProjectId;
    if (!(await ctx.store.getProject(pid))) throw new HttpError(404, "not_found", "no such project");
    return pid;
  };

  app.get("/api/secretary/settings", async (req) => {
    owner(req);
    return secretary.getSettings();
  });

  app.put("/api/secretary/settings", async (req) => {
    const p = owner(req);
    const body = Settings.parse(req.body);
    if (body.accountId) await checkAccount(body.accountId);
    const v = await secretary.setSettings(body);
    await ctx.security.record({ type: "secretary.settings_changed", outcome: "succeeded", actor: p.actor, ip: req.ip, detail: `secretary: ${v.model}, up to ${v.maxParallel} parallel, account ${v.accountId ?? "server default"}` }).catch(() => undefined);
    return v;
  });

  app.get("/api/secretary/projects/:pid/requests", async (req) => {
    owner(req);
    const pid = await project(req);
    return { requests: await secretary.list(pid), settings: secretary.getSettings(), busy: await secretary.busySlots(pid).catch(() => null) };
  });

  app.post("/api/secretary/projects/:pid/requests", async (req, reply) => {
    const p = owner(req);
    const pid = await project(req);
    const body = Ask.parse(req.body);
    const r = await secretary.submit(pid, { id: p.actor.id, name: p.actor.displayName ?? "owner" }, { text: body.text, key: body.idempotencyKey, route: body.route, model: body.model, agent: body.agent });
    return reply.status(r.duplicate ? 200 : 202).send(r);
  });

  app.post("/api/secretary/projects/:pid/requests/:id/redo", async (req) => {
    const p = owner(req);
    const pid = await project(req);
    const body = Redo.parse(req.body ?? {});
    return { request: await secretary.redo(pid, (req.params as { id: string }).id, { id: p.actor.id, name: p.actor.displayName ?? "owner" }, body) };
  });
}
