import type { ProjectId } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { DelegationInput } from "./delegation";
import type { AppContext } from "../app";
import { HttpError } from "../http/errors";
import type { ProjectControls } from "./controls";
import type { Dispatcher } from "./dispatcher";
import type { AgentRegistry } from "./identity";

/*
 * The owner's side of the dispatcher: send a message to an existing session (orch, tl, ...) from
 * Commander, see every message with its delivery, reply and action state, and set the project's
 * HOLD / FREEZE / STOP. Owner only; reads are plain GETs with no side effect.
 */

const Send = z.strictObject({
  to: z.string().min(1).max(64),
  text: z.string().min(1).max(16_000),
  action: z.string().min(1).max(500).optional(),
  idempotencyKey: z.string().regex(/^[\x21-\x7e]{8,128}$/),
  priority: z.enum(["critical", "high", "normal", "low"]).optional(),
  refs: z.array(z.string().min(1).max(80)).max(5).optional(),
  ttlMinutes: z.number().int().min(1).max(10080).optional(),
});
const Control = z.strictObject({ state: z.enum(["none", "hold", "freeze", "stop"]), reason: z.string().max(300).default("") });

export function registerComms(app: FastifyInstance, ctx: AppContext, deps: { dispatcher: Dispatcher; agents: AgentRegistry; controls: ProjectControls; refresh: (projectId: string) => Promise<void> }): void {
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

  app.get("/api/comms/projects/:pid/messages", async (req) => {
    owner(req);
    const pid = await project(req);
    const q = req.query as { open?: string };
    return { messages: deps.dispatcher.list({ projectId: pid, open: q.open === "1", limit: 200 }), control: deps.controls.get(pid) ?? { state: "none" } };
  });

  app.get("/api/comms/messages/:id", async (req) => {
    owner(req);
    const m = deps.dispatcher.get((req.params as { id: string }).id);
    if (!m) throw new HttpError(404, "not_found", "no such message");
    const replies = m.replies.map((r) => deps.dispatcher.get(r)).filter((x) => x !== null).map((r) => ({ ...deps.dispatcher.view(r), text: r.text }));
    return { message: { ...deps.dispatcher.view(m), text: m.text }, replies, timeline: deps.dispatcher.timeline(m.id) ?? [] };
  });

  /** The owner sends a message to an existing session. It is the owner's own instruction (authority from the login). */
  app.post("/api/comms/projects/:pid/messages", async (req, reply) => {
    const p = owner(req);
    const pid = await project(req);
    const body = Send.parse(req.body);
    await deps.refresh(pid);
    const r = await deps.dispatcher.submit({ projectId: pid, from: { kind: "owner", id: p.actor.id, name: p.actor.displayName ?? "owner" }, to: body.to, text: body.text, action: body.action, kind: body.action ? "request" : "message", idempotencyKey: body.idempotencyKey, priority: body.priority, refs: body.refs, ttlMinutes: body.ttlMinutes });
    if (!r.duplicate) {
      await ctx.security.record({ type: "comms.message_sent", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: pid, detail: `${r.message.id} to ${r.message.to.name}${body.action ? ` (request: ${body.action.slice(0, 120)})` : ""}` }).catch(() => undefined);
    }
    return reply.status(r.duplicate ? 200 : 201).send(r);
  });

  /** The optional audit digest of operational messages to one GitHub issue (never the delivery path). */
  app.get("/api/comms/projects/:pid/mirror", async (req) => {
    owner(req);
    const pid = await project(req);
    if (!ctx.comms?.mirror) throw new HttpError(404, "not_found", "messaging is not available on this server");
    return ctx.comms.mirror.get(pid);
  });

  app.put("/api/comms/projects/:pid/mirror", async (req) => {
    const p = owner(req);
    const pid = await project(req);
    if (!ctx.comms?.mirror) throw new HttpError(404, "not_found", "messaging is not available on this server");
    const body = z.strictObject({ issue: z.number().int().min(1).max(10_000_000), enabled: z.boolean() }).parse(req.body ?? {});
    try {
      await ctx.comms.mirror.set(pid, body.issue, body.enabled, p.actor.displayName ?? p.actor.id);
    } catch (e) {
      throw new HttpError(409, "conflict", e instanceof Error ? e.message : "not possible");
    }
    await ctx.security.record({ type: "comms.mirror_changed", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: pid, detail: `issue #${body.issue}: ${body.enabled ? "on" : "off"}` }).catch(() => undefined);
    return ctx.comms.mirror.get(pid);
  });

  /** The owner's delegations to advisor connections in this project, and the connections that exist. */
  app.get("/api/comms/projects/:pid/delegations", async (req) => {
    const p = owner(req);
    const pid = await project(req);
    const store = ctx.comms?.delegations;
    if (!store) throw new HttpError(404, "not_found", "messaging is not available on this server");
    return { delegations: store.list(pid), clients: ctx.mcpClients?.(p.actor.id) ?? [] };
  });

  /** The owner authorizes one advisor connection to send specific messages on the owner's behalf. */
  app.post("/api/comms/projects/:pid/delegations", async (req, reply) => {
    const p = owner(req);
    const pid = await project(req);
    const store = ctx.comms?.delegations;
    if (!store) throw new HttpError(404, "not_found", "messaging is not available on this server");
    const body = DelegationInput.parse(req.body ?? {});
    const known = ctx.mcpClients?.(p.actor.id) ?? [];
    const client = known.find((c) => c.clientId === body.clientId);
    if (!client) throw new HttpError(400, "invalid_input", "that advisor connection is not connected to your Commander (connect it first)");
    const g = await store.create(pid, { ...body, clientName: client.clientName ?? body.clientName }, p.actor.displayName ?? p.actor.id);
    await ctx.security.record({ type: "comms.delegation_created", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: pid, detail: `${g.id} to ${g.clientName || g.clientId}: ${g.kinds.join("+")} to ${g.agents.join(",")} up to ${g.maxPriority}, until ${g.expiresAt}` }).catch(() => undefined);
    return reply.status(201).send({ delegation: g });
  });

  app.post("/api/comms/projects/:pid/delegations/:id/revoke", async (req) => {
    const p = owner(req);
    const pid = await project(req);
    const g = await ctx.comms?.delegations?.revoke(pid, (req.params as { id: string }).id, p.actor.displayName ?? p.actor.id);
    if (!g) throw new HttpError(404, "not_found", "no such delegation in this project");
    await ctx.security.record({ type: "comms.delegation_revoked", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: pid, detail: g.id }).catch(() => undefined);
    return { delegation: g };
  });

  /** The owner withdraws a message nobody has read yet (any sender's). */
  app.post("/api/comms/messages/:id/cancel", async (req) => {
    const p = owner(req);
    const body = z.strictObject({ reason: z.string().max(300).optional() }).parse(req.body ?? {});
    const m = await deps.dispatcher.cancel({ kind: "owner", id: p.actor.id, name: p.actor.displayName ?? "owner" }, (req.params as { id: string }).id, body.reason);
    await ctx.security.record({ type: "comms.message_cancelled", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: m.projectId as ProjectId, detail: `${m.id} to ${m.to.name}` }).catch(() => undefined);
    return { message: m };
  });

  app.get("/api/comms/projects/:pid/agents", async (req) => {
    owner(req);
    const pid = await project(req);
    // Read only: identities are refreshed by the server loop and by writes, never by a GET.
    return { agents: deps.agents.list(pid).map((a) => ({ ...a, pending: deps.dispatcher.pendingCount(a.agentId), communication: ctx.comms?.health?.(a) ?? null })) };
  });

  app.put("/api/comms/projects/:pid/control", async (req) => {
    const p = owner(req);
    const pid = await project(req);
    const body = Control.parse(req.body);
    const e = await deps.controls.set(pid, body.state, body.reason, p.actor.displayName ?? p.actor.id);
    await ctx.security.record({ type: "comms.control_changed", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: pid, detail: `${body.state.toUpperCase()}${body.reason ? `: ${body.reason}` : ""}` }).catch(() => undefined);
    void deps.dispatcher.pump().catch(() => undefined);
    return e;
  });
}
