import type { Observed } from "@aicommander/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { infraStream, projectStream, type ProjectEventStream, type StreamItem, type StreamStatus } from "../api/events";

export type Load<T> =
  | { state: "loading"; data?: undefined; observed?: undefined; error?: undefined }
  | { state: "ready"; data: T | null; observed: Observed<T>; error?: undefined }
  | { state: "error"; error: ApiRequestError; data?: undefined; observed?: undefined };

/**
 * Fetch an Observed<T> endpoint. State is keyed by `deps`: when they change
 * (another project/session/document), the previous resource's data is never
 * returned, even for one render. `reload()` refetches the same resource and
 * keeps showing its current data meanwhile. Late responses are discarded.
 */
export function useObserved<T>(fetcher: ((signal: AbortSignal) => Promise<Observed<T>>) | null, deps: unknown[]) {
  const key = JSON.stringify(deps);
  const [entry, setEntry] = useState<{ key: string; load: Load<T> }>({ key, load: { state: "loading" } });
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => {
    if (!fetcher) return;
    const ac = new AbortController();
    fetcher(ac.signal).then(
      (observed) => !ac.signal.aborted && setEntry({ key, load: { state: "ready", data: observed.data, observed } }),
      (e: unknown) => {
        if (ac.signal.aborted) return;
        const err =
          e instanceof ApiRequestError
            ? e
            : new ApiRequestError(0, { code: "internal", message: String(e), retryable: false });
        setEntry({ key, load: { state: "error", error: err } });
      },
    );
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);
  const load: Load<T> = entry.key === key ? entry.load : { state: "loading" };
  return [load, reload] as const;
}

type Handlers = { onItem?: (i: StreamItem) => void; onResync?: () => void; onLive?: () => void };

function useStream(stream: ProjectEventStream | null, handlers: Handlers): StreamStatus {
  const [status, setStatus] = useState<StreamStatus>("connecting");
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    if (!stream) return;
    return stream.subscribe({
      onItem: (i) => ref.current.onItem?.(i),
      onResync: () => ref.current.onResync?.(),
      onStatus: (s) => {
        setStatus(s);
        if (s === "live") ref.current.onLive?.();
      },
    });
  }, [stream]);
  return status;
}

/** Subscribe to the project's SSE stream for the lifetime of the component. */
export function useProjectEvents(projectId: string | undefined, handlers: Handlers): StreamStatus {
  return useStream(projectId ? projectStream(projectId) : null, handlers);
}

/** Subscribe to global infrastructure telemetry. `onLive` fires on every (re)connect: re-fetch then. */
export function useInfraEvents(handlers: Handlers): StreamStatus {
  return useStream(infraStream(), handlers);
}

/** Re-render every `ms` so relative times stay current. */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function usePersistentState<T extends string>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      return (localStorage.getItem(key) as T | null) ?? initial;
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (nv: T) => {
      setV(nv);
      try {
        localStorage.setItem(key, nv);
      } catch {
        /* storage unavailable: keep in memory */
      }
    },
    [key],
  );
  return [v, set];
}

export type OwnerEventType = "ready" | "runtimes.changed" | "approvals.changed" | "github.changed" | "accounts.changed" | "mcp.changed" | "tower.changed";

/**
 * Owner-wide change hints (GET /api/events): runtime assignments and
 * approvals. No history: `ready` fires on every (re)connect, so re-fetch then.
 * The browser's EventSource reconnects by itself. `onStatus` (optional)
 * follows the connection: live once `ready` arrives, reconnecting/offline on errors.
 */
export function useOwnerEvents(onEvent: (type: OwnerEventType, data: unknown) => void, onStatus?: (s: StreamStatus) => void) {
  const ref = useRef(onEvent);
  ref.current = onEvent;
  const statusRef = useRef(onStatus);
  statusRef.current = onStatus;
  useEffect(() => {
    if (typeof EventSource === "undefined") {
      statusRef.current?.("offline");
      return;
    }
    const es = new EventSource("/api/events");
    if (statusRef.current) es.onerror = () => statusRef.current?.(es.readyState === 2 ? "offline" : "reconnecting");
    const types: OwnerEventType[] = ["ready", "runtimes.changed", "approvals.changed", "github.changed", "accounts.changed", "mcp.changed", "tower.changed"];
    const handlers = types.map((t) => {
      const h = (e: MessageEvent) => {
        if (t === "ready") statusRef.current?.("live");
        let data: unknown = null;
        try {
          data = JSON.parse(String(e.data));
        } catch {
          /* hints only */
        }
        ref.current(t, data);
      };
      es.addEventListener(t, h as EventListener);
      return [t, h] as const;
    });
    return () => {
      for (const [t, h] of handlers) es.removeEventListener?.(t, h as EventListener);
      es.close();
    };
  }, []);
}

/** Pending approvals per project, kept current by owner events and a slow poll. */
export function useApprovalSummary() {
  const [load, reload] = useObserved((s) => api.approvalSummary(s), []);
  useOwnerEvents((t) => (t === "approvals.changed" || t === "ready") && reload());
  useEffect(() => {
    const t = setInterval(reload, 60_000);
    return () => clearInterval(t);
  }, [reload]);
  return load.state === "ready" ? load.data : null;
}
