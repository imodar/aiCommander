import type { ServerResponse } from "node:http";
import type { ProjectId } from "@aicommander/contracts";
import { type ChangeBus, type Cursor, type ProjectFeed } from "./feed";

export interface SseOptions {
  heartbeatMs: number;
  /** Close a client that has not drained its buffer within this time; it reconnects with its cursor. */
  drainTimeoutMs: number;
  /** Called at every heartbeat; returning false ends the stream (logout, expiry, revoked access). */
  stillAuthorized: () => boolean;
  onError: (e: unknown) => void;
  /** Aborted on server shutdown: the stream ends and its socket is closed so close() does not wait. */
  shutdown?: AbortSignal;
}

export const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store",
  connection: "keep-alive",
  "x-accel-buffering": "no", // nginx: do not buffer the stream
  "x-content-type-options": "nosniff",
  // Hijacked responses skip the onSend hook, so the defensive headers are repeated here.
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-origin",
};

/**
 * Ends a hijacked stream on shutdown. A reader that is not draining would keep
 * `res.end()` (and so the socket) open past the shutdown deadline, which would
 * skip `store.close()`: the socket is destroyed once the end is flushed, or
 * after `graceMs` at the latest. Fastify does not close hijacked sockets itself.
 */
export function endForShutdown(res: ServerResponse, graceMs = 1000): void {
  const destroy = () => res.socket?.destroy();
  const t = setTimeout(() => {
    destroy();
    res.destroy();
  }, graceMs);
  t.unref();
  if (res.writableEnded) {
    if (!res.socket || res.socket.destroyed) clearTimeout(t);
    return;
  }
  res.end(() => {
    clearTimeout(t);
    destroy();
  });
}

/**
 * Serves one SSE connection: replays everything after `cursor`, then pushes
 * new events whenever the bus signals a commit for this project. A heartbeat
 * also triggers a pump, so a write path that forgot to notify is only delayed,
 * never lost.
 */
export function serveProjectEvents(
  res: ServerResponse,
  feed: ProjectFeed,
  bus: ChangeBus,
  projectId: ProjectId,
  start: Cursor,
  opts: SseOptions,
): Promise<void> {
  let cursor = start;
  const encode = feed.cursors.encoder(projectId);
  let closed = false;
  let running = false;
  let again = false;

  return new Promise<void>((resolve) => {
    const finish = () => {
      if (closed) return;
      closed = true;
      clearInterval(hb);
      unsubscribe();
      opts.shutdown?.removeEventListener("abort", onShutdown);
      if (!res.writableEnded) res.end();
      resolve();
    };

    const write = async (chunk: string) => {
      if (closed) return;
      if (res.write(chunk)) return;
      await new Promise<void>((ok) => {
        const t = setTimeout(() => {
          finish();
          res.destroy();
          ok();
        }, opts.drainTimeoutMs);
        res.once("drain", () => {
          clearTimeout(t);
          ok();
        });
      });
    };

    const pump = async () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          let more = true;
          while (more && !closed) {
            const batch = await feed.collect(projectId, cursor, encode);
            for (const it of batch.items) {
              if (closed) return;
              await write(`id: ${it.cursor}\nevent: ${it.event.type}\ndata: ${JSON.stringify(it.event)}\n\n`);
            }
            cursor = batch.cursor;
            more = batch.more && batch.items.length > 0;
          }
        } while (again && !closed);
      } catch (e) {
        opts.onError(e);
        finish();
      } finally {
        running = false;
      }
    };

    const unsubscribe = bus.subscribe(projectId, () => void pump());
    const hb = setInterval(() => {
      if (!opts.stillAuthorized()) return finish();
      void write(": heartbeat\n\n").then(pump);
    }, opts.heartbeatMs);

    res.on("close", finish);
    const onShutdown = () => {
      endForShutdown(res);
      finish();
    };
    if (opts.shutdown?.aborted) return onShutdown();
    opts.shutdown?.addEventListener("abort", onShutdown, { once: true });
    res.writeHead(200, SSE_HEADERS);
    void write("retry: 3000\n\n").then(pump);
  });
}
