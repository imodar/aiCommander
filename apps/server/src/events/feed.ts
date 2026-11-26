import { EventEmitter } from "node:events";
import { type EventEnvelope, ProjectId, type ProjectId as ProjectIdT, SessionId, type SessionId as SessionIdT, EventEnvelope as EventEnvelopeSchema } from "@aicommander/contracts";
import { type CommanderStore, isStoreError } from "@aicommander/filestore";
import { z } from "zod";

/*
 * Project event feed for SSE. A project's events live in several streams
 * (the project log plus two logs per session), each with its own gapless seq.
 * The resume cursor records the last seq delivered per stream, so replay after
 * reconnect is exact: nothing skipped, nothing repeated, regardless of clocks.
 *
 * Wire form: "c1." + base64url(JSON {p: projectSeq, s: {sessionId: [eventsSeq, messagesSeq]}})
 */

const CursorSchema = z.strictObject({
  p: z.int().min(0),
  s: z.record(SessionId, z.tuple([z.int().min(0), z.int().min(0)])),
});
export type Cursor = { p: number; s: Record<string, [number, number]> };

/** Fits Node's default 16 KiB header limit for Last-Event-ID (~250 sessions per project). */
export const MAX_CURSOR_CHARS = 12 * 1024;

export function encodeCursor(c: Cursor): string {
  return `c1.${Buffer.from(JSON.stringify(c)).toString("base64url")}`;
}

/** Unknown or malformed cursors restart from the beginning (clients dedupe on event id). */
export function decodeCursor(raw: string | undefined): Cursor {
  if (!raw || raw.length > MAX_CURSOR_CHARS || !raw.startsWith("c1.")) return { p: 0, s: {} };
  try {
    const parsed = CursorSchema.safeParse(JSON.parse(Buffer.from(raw.slice(3), "base64url").toString("utf8")));
    return parsed.success ? (parsed.data as Cursor) : { p: 0, s: {} };
  } catch {
    return { p: 0, s: {} };
  }
}

/** In-process change notification. Every write path calls notify(projectId) after its commit. */
export class ChangeBus {
  private readonly ee = new EventEmitter();
  constructor() {
    this.ee.setMaxListeners(0);
  }
  notify(projectId: ProjectIdT): void {
    this.ee.emit(projectId);
  }
  subscribe(projectId: ProjectIdT, fn: () => void): () => void {
    this.ee.on(projectId, fn);
    return () => void this.ee.off(projectId, fn);
  }
}

type ReadProjectStream = (projectId: ProjectIdT, afterSeq: number, limit: number) => Promise<EventEnvelope[]>;

/**
 * Reads the project lifecycle stream. Uses CommanderStore.readProjectStream
 * when present (being added in the storage workstream); until then reads the
 * same cached, already-verified log through FileStore.openLog.
 * TODO(storage-pr): drop the fallback once readProjectStream is on main.
 */
function projectStreamReader(store: CommanderStore): ReadProjectStream {
  const native = (store as unknown as { readProjectStream?: ReadProjectStream }).readProjectStream;
  if (typeof native === "function") return native.bind(store);
  return async (projectId, afterSeq, limit) => {
    ProjectId.parse(projectId);
    const log = await store.files.openLog(["projects", projectId, "events", "project.jsonl"], EventEnvelopeSchema, { create: false });
    return (log?.read(afterSeq, limit) ?? []).map((r) => r.data);
  };
}

export interface FeedItem {
  event: EventEnvelope;
  cursor: string;
}

interface Head {
  events: EventEnvelope[];
  i: number;
  apply: (c: Cursor, e: EventEnvelope) => void;
}

export class ProjectFeed {
  private readonly readProject: ReadProjectStream;

  constructor(private readonly store: CommanderStore) {
    this.readProject = projectStreamReader(store);
  }

  /**
   * Events after `cursor`, merged across streams in recordedAt order while
   * preserving each stream's own seq order. `more` is true when some stream
   * hit the batch limit and the caller should call again.
   */
  async collect(projectId: ProjectIdT, cursor: Cursor, perStream = 200): Promise<{ items: FeedItem[]; more: boolean; cursor: Cursor }> {
    const heads: Head[] = [];
    let more = false;
    const proj = await this.readProject(projectId, cursor.p, perStream);
    if (proj.length === perStream) more = true;
    heads.push({ events: proj, i: 0, apply: (c, e) => void (c.p = e.seq) });

    for (const dir of await this.store.files.listDir(["projects", projectId, "sessions"])) {
      const sid = SessionId.safeParse(dir);
      if (!sid.success) continue;
      const s: SessionIdT = sid.data;
      const [evSeq, msgSeq] = cursor.s[s] ?? [0, 0];
      let ev: EventEnvelope[];
      let msgs: EventEnvelope[];
      try {
        ev = await this.store.readStream(projectId, s, "events", evSeq, perStream);
        msgs = await this.store.readStream(projectId, s, "messages", msgSeq, perStream);
      } catch (e) {
        if (isStoreError(e, "NOT_FOUND")) continue; // interrupted create: no session yet
        throw e;
      }
      if (ev.length === perStream || msgs.length === perStream) more = true;
      heads.push({ events: ev, i: 0, apply: (c, e) => void (c.s[s] = [e.seq, c.s[s]?.[1] ?? 0]) });
      heads.push({ events: msgs, i: 0, apply: (c, e) => void (c.s[s] = [c.s[s]?.[0] ?? 0, e.seq]) });
    }

    const cur: Cursor = { p: cursor.p, s: { ...cursor.s } };
    const items: FeedItem[] = [];
    for (;;) {
      let best: Head | null = null;
      for (const h of heads) {
        const e = h.events[h.i];
        if (e && (!best || e.recordedAt < best.events[best.i]!.recordedAt)) best = h;
      }
      if (!best) break;
      const e = best.events[best.i++]!;
      best.apply(cur, e);
      // Each SSE id is a self-contained resume point.
      items.push({ event: e, cursor: encodeCursor({ p: cur.p, s: { ...cur.s } }) });
    }
    return { items, more, cursor: cur };
  }
}
