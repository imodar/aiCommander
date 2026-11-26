import type { Observed } from "@aicommander/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiRequestError } from "../api/client";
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
