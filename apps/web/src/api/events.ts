import { EventEnvelope } from "@aicommander/contracts";

/**
 * Live operational events over SSE (GET /api/projects/:pid/events).
 *
 * - Frames: `id:` opaque resume cursor, `event:` type, `data:` JSON.
 * - The browser's EventSource resends Last-Event-ID on its own reconnects, so
 *   the server replays what we missed. If the browser gives up (CLOSED), we
 *   reopen with backoff and emit "resync" so views refetch their snapshot;
 *   a fresh EventSource cannot set Last-Event-ID.
 * - Platform events are validated against the shared EventEnvelope schema and
 *   deduplicated by event id. Infra events are hints: consumers re-fetch.
 */
export const PLATFORM_EVENT_TYPES = EventEnvelope.options.map((o) => o.shape.type.value);
export const INFRA_EVENT_TYPES = ["infra.server.reachability", "infra.server.metrics", "infra.container.changed"] as const;

export type StreamStatus = "connecting" | "live" | "reconnecting" | "offline";

export type StreamItem =
  | { kind: "platform"; cursor: string | null; event: EventEnvelope; receivedAt: number }
  | { kind: "infra"; cursor: string | null; type: (typeof INFRA_EVENT_TYPES)[number]; data: unknown; receivedAt: number }
  | { kind: "invalid"; cursor: string | null; type: string; reason: string; receivedAt: number };

export interface StreamListener {
  onItem?(item: StreamItem): void;
  onStatus?(status: StreamStatus): void;
  /** Something may have been missed: refetch snapshots. */
  onResync?(): void;
}

type ESLike = Pick<EventSource, "addEventListener" | "close" | "readyState"> & { onopen: unknown; onerror: unknown };
export type EventSourceFactory = (url: string) => ESLike;

const MAX_SEEN = 5000;
/*
 * Largest frame accepted. A message may carry 64 KiB of inline text, which
 * JSON escaping can grow up to 6x (\u0000 style), plus the envelope: about
 * 394 KB worst case. 1 MiB leaves headroom. Anything larger is dropped and
 * listeners are told to resync, so the snapshot fills the gap.
 */
const MAX_FRAME_BYTES = 1024 * 1024;

export class ProjectEventStream {
  private es: ESLike | null = null;
  private listeners = new Set<StreamListener>();
  private seen = new Set<string>();
  private seenOrder: string[] = [];
  private retry = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private hadError = false;
  private closed = false;
  status: StreamStatus = "connecting";

  constructor(
    readonly url: string,
    private readonly factory: EventSourceFactory = (u) => new EventSource(u) as unknown as ESLike,
    private readonly schedule: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> = (fn, ms) => setTimeout(fn, ms),
  ) {}

  subscribe(l: StreamListener): () => void {
    this.listeners.add(l);
    l.onStatus?.(this.status);
    if (!this.es && !this.timer) this.open();
    return () => {
      this.listeners.delete(l);
      if (this.listeners.size === 0) this.close();
    };
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.es?.close();
    this.es = null;
  }

  private setStatus(s: StreamStatus) {
    if (this.status === s) return;
    this.status = s;
    for (const l of this.listeners) l.onStatus?.(s);
  }

  private open() {
    this.closed = false;
    const es = this.factory(this.url);
    this.es = es;
    es.onopen = () => {
      this.retry = 0;
      this.setStatus("live");
      if (this.hadError) {
        this.hadError = false;
        for (const l of this.listeners) l.onResync?.();
      }
    };
    es.onerror = () => {
      this.hadError = true;
      // CONNECTING (0): the browser is retrying with Last-Event-ID. CLOSED (2): it gave up.
      if (es.readyState === 2) {
        es.close();
        this.es = null;
        this.setStatus("offline");
        const delay = Math.min(30_000, 1000 * 2 ** this.retry++) + Math.floor(Math.random() * 500);
        this.timer = this.schedule(() => {
          this.timer = null;
          if (!this.closed && this.listeners.size) {
            this.setStatus("reconnecting");
            this.open();
          }
        }, delay);
      } else {
        this.setStatus("reconnecting");
      }
    };
    for (const t of PLATFORM_EVENT_TYPES) es.addEventListener(t, (e) => this.handle(t, e as MessageEvent));
    for (const t of INFRA_EVENT_TYPES) es.addEventListener(t, (e) => this.handle(t, e as MessageEvent));
  }

  /** Exposed for tests. */
  handle(type: string, e: Pick<MessageEvent, "data" | "lastEventId">) {
    const cursor = e.lastEventId || null;
    const receivedAt = Date.now();
    const raw = typeof e.data === "string" ? e.data : "";
    let item: StreamItem;
    if (raw.length > MAX_FRAME_BYTES) {
      item = { kind: "invalid", cursor, type, reason: "frame too large", receivedAt };
    } else {
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        json = undefined;
      }
      if ((INFRA_EVENT_TYPES as readonly string[]).includes(type)) {
        item = { kind: "infra", cursor, type: type as (typeof INFRA_EVENT_TYPES)[number], data: json, receivedAt };
      } else {
        const parsed = EventEnvelope.safeParse(json);
        if (!parsed.success || parsed.data.type !== type) {
          item = { kind: "invalid", cursor, type, reason: "does not match the event contract", receivedAt };
        } else {
          if (this.seen.has(parsed.data.id)) return;
          this.remember(parsed.data.id);
          item = { kind: "platform", cursor, event: parsed.data, receivedAt };
        }
      }
    }
    for (const l of this.listeners) l.onItem?.(item);
    // A dropped frame is a gap in the stream: reload snapshots so nothing is silently missing.
    if (item.kind === "invalid" && item.reason === "frame too large") for (const l of this.listeners) l.onResync?.();
  }

  private remember(id: string) {
    this.seen.add(id);
    this.seenOrder.push(id);
    if (this.seenOrder.length > MAX_SEEN) this.seen.delete(this.seenOrder.shift()!);
  }
}

const streams = new Map<string, ProjectEventStream>();

function shared(url: string): ProjectEventStream {
  let s = streams.get(url);
  if (!s) {
    s = new ProjectEventStream(url);
    streams.set(url, s);
  }
  return s;
}

/** One shared stream per project for the whole app. */
export const projectStream = (projectId: string) => shared(`/api/projects/${encodeURIComponent(projectId)}/events`);

/** Global infrastructure telemetry (not project-scoped, no replay: re-fetch on every (re)connect). */
export const infraStream = () => shared("/api/infra/events");
