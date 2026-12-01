import { AccountId, AddOmniRouteKeyRequest, CreateAccountRequest, LoginCodeRequest, nowTimestamp, UpdateAccountRequest } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { z } from "zod";
import type { AppContext } from "../app";
import { HttpError } from "../http/errors";

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  // Messages name the field and rule only; zod never echoes the submitted value here.
  if (!r.success) throw new HttpError(400, "invalid_input", r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

/** Owner only. Secrets go in, never out: no route returns a stored value. */
export function registerAccountRoutes(app: FastifyInstance, ctx: AppContext): void {
  const svc = ctx.accounts;
  const id = (req: FastifyRequest) => {
    const r = AccountId.safeParse((req.params as { id?: string }).id);
    if (!r.success) throw new HttpError(404, "not_found", "account not found");
    return r.data;
  };
  const audit = (req: FastifyRequest, event: string, fields: Record<string, unknown>) => req.log.info({ audit: event, by: req.principal?.actor.id, ...fields }, "account audit");

  app.get("/api/accounts", async (req) => {
    ctx.requireScope(req, "admin");
    return { data: await svc.list(), source: "filestore", observedAt: nowTimestamp(), freshness: "fresh", confidence: "reported", capability: svc.storeConfigured ? "supported" : "disabled", errors: [] };
  });

  app.post("/api/accounts", async (req, reply) => {
    ctx.requireScope(req, "admin");
    const a = await svc.create(parse(CreateAccountRequest, req.body));
    audit(req, "account.created", { accountId: a.id, kind: a.kind, state: a.status.state });
    return reply.status(201).send(a);
  });

  app.patch("/api/accounts/:id", async (req) => {
    ctx.requireScope(req, "admin");
    const body = parse(UpdateAccountRequest, req.body);
    const a = await svc.update(id(req), body);
    audit(req, "account.updated", { accountId: a.id, kind: a.kind, rotated: Boolean(body.secret), activated: Boolean(body.active) });
    return a;
  });

  app.delete("/api/accounts/:id", async (req, reply) => {
    ctx.requireScope(req, "admin");
    const aid = id(req);
    await svc.remove(aid);
    audit(req, "account.removed", { accountId: aid });
    return reply.status(204).send();
  });

  app.post("/api/accounts/:id/check", async (req) => {
    ctx.requireScope(req, "admin");
    const a = await svc.check(id(req));
    audit(req, "account.checked", { accountId: a.id, state: a.status.state });
    return a;
  });

  app.get("/api/accounts/:id/login", async (req) => {
    ctx.requireScope(req, "admin");
    return { flow: svc.loginState(id(req)) };
  });

  app.post("/api/accounts/:id/login", async (req) => {
    ctx.requireScope(req, "admin");
    const flow = await svc.startLogin(id(req));
    audit(req, "account.login.started", { accountId: flow.accountId });
    return flow;
  });

  app.post("/api/accounts/:id/login/code", async (req) => {
    ctx.requireScope(req, "admin");
    const { code } = parse(LoginCodeRequest, req.body);
    const flow = svc.submitCode(id(req), code);
    audit(req, "account.login.code", { accountId: flow.accountId });
    return flow;
  });

  app.delete("/api/accounts/:id/login", async (req) => {
    ctx.requireScope(req, "admin");
    return { flow: svc.cancelLogin(id(req)) };
  });

  // OmniRoute free provider keys (docs/OMNIROUTE.md): in to OmniRoute once, never out.
  app.get("/api/omniroute/providers", async (req) => {
    ctx.requireScope(req, "admin");
    return svc.omniProviders();
  });

  app.post("/api/omniroute/providers", async (req, reply) => {
    ctx.requireScope(req, "admin");
    const body = parse(AddOmniRouteKeyRequest, req.body);
    const c = await svc.omniAddKey(body);
    audit(req, "omniroute.key.added", { provider: body.provider, connectionId: c.id, test: c.test });
    return reply.status(201).send(c);
  });

  app.delete("/api/omniroute/providers/:cid", async (req, reply) => {
    ctx.requireScope(req, "admin");
    const cid = String((req.params as { cid?: string }).cid ?? "");
    await svc.omniRemove(cid);
    audit(req, "omniroute.key.removed", { connectionId: cid });
    return reply.status(204).send();
  });

  app.post("/api/accounts/:id/logout", async (req) => {
    ctx.requireScope(req, "admin");
    const a = await svc.logout(id(req));
    audit(req, "account.logout", { accountId: a.id });
    return a;
  });
}
