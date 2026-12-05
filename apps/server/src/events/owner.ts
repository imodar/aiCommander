import { EventEmitter } from "node:events";
import { nowTimestamp } from "@aicommander/contracts";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "../app";
import { endForShutdown, SSE_HEADERS } from "./sse";

/**
 * Owner-wide change notifications that are not tied to one project's event
 * log: runtime assignments and approvals. There is no history or cursor: on
 * every (re)connect the stream sends `ready`, and clients re-fetch the REST
 * routes. Events carry ids only, never content.
 */
export type OwnerEvent = { type: "runtimes.changed"; role: string } | { type: "approvals.changed"; projectId: string } | { type: "github.changed" } | { type: "accounts.changed" } | { type: "mcp.changed" } | { type: "tower.changed"; projectId: string };

export class OwnerEvents {
  private readonly ee = new EventEmitter();
  constructor() {
    this.ee.setMaxListeners(0);
  }
  emit(e: OwnerEvent): void {
    this.ee.emit("event", e);
  }
  on(fn: (e: OwnerEvent) => void): () => void {
    this.ee.on("event", fn);
    return () => void this.ee.off("event", fn);
  }
}

export function registerOwnerEvents(app: FastifyInstance, ctx: AppContext): void {
  const shutdown = new AbortController();
  app.addHook("preClose", async () => shutdown.abort());

  app.get("/api/events", async (req, reply) => {
    ctx.requireScope(req, "admin");
    const token = req.loginToken;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, SSE_HEADERS);
    res.write(`retry: 3000\n\nevent: ready\ndata: ${JSON.stringify({ refetch: true, at: nowTimestamp() })}\n\n`);
    await new Promise<void>((resolve) => {
      const off = ctx.ownerEvents.on((e) => {
        if (res.writableLength > 256 * 1024) return; // droppable hints; the client re-fetches on reconnect
        res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      });
      const done = () => {
        clearInterval(hb);
        off();
        shutdown.signal.removeEventListener("abort", onShutdown);
        if (!res.writableEnded) res.end();
        resolve();
      };
      const onShutdown = () => {
        endForShutdown(res);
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
}
