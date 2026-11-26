import { CreateMcpServerRequest, McpServerId, nowTimestamp, UpdateMcpServerRequest } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { z } from "zod";
import type { AppContext } from "../app";
import { HttpError } from "../http/errors";

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new HttpError(400, "invalid_input", r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

/** Owner only: MCP servers Commander's agents may use. Secret values are never returned. */
export function registerMcpServerRoutes(app: FastifyInstance, ctx: AppContext): void {
  const svc = ctx.mcpServers;
  const id = (req: FastifyRequest) => {
    const r = McpServerId.safeParse((req.params as { id?: string }).id);
    if (!r.success) throw new HttpError(404, "not_found", "MCP server not found");
    return r.data;
  };
  const audit = (req: FastifyRequest, event: string, fields: Record<string, unknown>) => req.log.info({ audit: event, by: req.principal?.actor.id, ...fields }, "mcp server audit");

  app.get("/api/mcp-servers", async (req) => {
    ctx.requireScope(req, "admin");
    const v = await svc.list();
    return { data: v, source: "filestore", observedAt: nowTimestamp(), freshness: "fresh", confidence: "reported", capability: v.storeConfigured ? "supported" : "disabled", errors: [] };
  });

  app.post("/api/mcp-servers", async (req, reply) => {
    ctx.requireScope(req, "admin");
    const s = await svc.create(parse(CreateMcpServerRequest, req.body));
    audit(req, "mcp.created", { id: s.id, transport: s.transport });
    return reply.status(201).send(s);
  });

  app.patch("/api/mcp-servers/:id", async (req) => {
    ctx.requireScope(req, "admin");
    const s = await svc.update(id(req), parse(UpdateMcpServerRequest, req.body));
    audit(req, "mcp.updated", { id: s.id });
    return s;
  });

  app.delete("/api/mcp-servers/:id", async (req, reply) => {
    ctx.requireScope(req, "admin");
    const sid = id(req);
    await svc.remove(sid);
    audit(req, "mcp.removed", { id: sid });
    return reply.status(204).send();
  });

  app.post("/api/mcp-servers/:id/test", async (req) => {
    ctx.requireScope(req, "admin");
    const s = await svc.test(id(req));
    audit(req, "mcp.tested", { id: s.id, state: s.status.state });
    return s;
  });
}
