import { nowTimestamp } from "@aicommander/contracts";
import { handleInfraRequest, type InfraMonitor } from "@aicommander/monitoring";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "../app";
import { SSE_HEADERS } from "../events/sse";

/*
 * Read-only infrastructure routes from @aicommander/monitoring, owner-only.
 * The package does no authentication itself; every route here requires the
 * owner's admin scope (service tokens never see infrastructure).
 *
 * GET /api/infra/events is a telemetry stream: no durable cursor. On every
 * (re)connect it first sends `event: ready`, telling the client to re-fetch
 * the REST routes for a fresh snapshot.
 */
export function registerInfra(app: FastifyInstance, ctx: AppContext, monitor: InfraMonitor | null): void {
  // Hijacked streams would keep app.close() waiting; end them before the server closes.
  const shutdown = new AbortController();
  app.addHook("preClose", async () => shutdown.abort());

  app.get("/api/infra/events", async (req, reply) => {
    ctx.requireScope(req, "admin");
    const token = req.loginToken;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, SSE_HEADERS);
    res.write(`retry: 3000\n\nevent: ready\ndata: ${JSON.stringify({ refetch: true, monitoring: monitor ? "enabled" : "disabled", at: nowTimestamp() })}\n\n`);
    const onEvent = (e: { type: string }) => {
      // Telemetry is droppable: skip events while the client is not draining instead of buffering without bound.
      if (res.writableLength > 1024 * 1024) return;
      res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    };
    monitor?.on("event", onEvent);
    await new Promise<void>((resolve) => {
      const done = () => {
        clearInterval(hb);
        monitor?.off("event", onEvent);
        shutdown.signal.removeEventListener("abort", onShutdown);
        if (!res.writableEnded) res.end();
        resolve();
      };
      const onShutdown = () => {
        if (!res.writableEnded) res.end(() => res.socket?.destroy());
        done();
      };
      const hb = setInterval(() => {
        if (token && !ctx.sessions.peek(token)) return done();
        res.write(": heartbeat\n\n");
      }, ctx.sseHeartbeatMs);
      res.on("close", done);
      if (shutdown.signal.aborted) onShutdown();
      else shutdown.signal.addEventListener("abort", onShutdown, { once: true });
    });
  });

  app.route({
    method: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    url: "/api/infra/*",
    handler: async (req, reply) => {
      ctx.requireScope(req, "admin");
      if (!monitor) {
        if (req.method !== "GET") return reply.status(405).send({ error: { code: "unsupported", message: "read-only", retryable: false } });
        return { data: null, source: "adapter:hostbridge", observedAt: nowTimestamp(), freshness: "unknown", confidence: "unknown", capability: "disabled", errors: [] };
      }
      const r = await handleInfraRequest(monitor, req.method, new URL(req.url, "http://localhost"));
      if (!r) return reply.status(404).send({ error: { code: "not_found", message: "no such route", retryable: false } });
      return reply.status(r.status).send(r.body);
    },
  });
}
