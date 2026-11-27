import { randomBytes } from "node:crypto";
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
 * Wire forms:
 *  - "c1." + base64url(JSON {p: projectSeq, s: {sessionId: [eventsSeq, messagesSeq]}}), self-contained,
 *    used while it stays under INLINE_CURSOR_CHARS (about 90 sessions).
 *  - "c2." + base64url(JSON {b: baseId, p, s: delta}) for larger projects: `b` names a snapshot
 *    the server keeps in memory and `s` holds only the sessions that moved since it, so the id
 *    stays a few KiB however many sessions the project has. An unknown base (server restart,
 *    evicted snapshot) replays from the beginning, and clients dedupe on EventEnvelope.id.
 */

const CursorSchema = z.strictObject({
  p: z.int().min(0),
  s: z.record(SessionId, z.tuple([z.int().min(0), z.int().min(0)])),
});
export type Cursor = { p: number; s: Record<string, [number, number]> };

/** Fits Node's default 16 KiB header limit for Last-Event-ID; larger cursors are refused. */
export const MAX_CURSOR_CHARS = 12 * 1024;
/** Above this a self-contained cursor is replaced by a snapshot reference plus delta. */
export const INLINE_CURSOR_CHARS = 4 * 1024;
/** A delta larger than this starts a new snapshot. */
const MAX_DELTA_CHARS = 2 * 1024;
const MAX_SNAPSHOTS = 512;

const RefCursorSchema = z.strictObject({
  b: z.string().regex(/^[0-9a-f]{32}$/),
  p: z.int().min(0),
  s: CursorSchema.shape.s,
});

export function encodeCursor(c: Cursor): string {
  return `c1.${Buffer.from(JSON.stringify(c)).toString("base64url")}`;
}

/** Unknown or malformed cursors restart from the beginning (clients dedupe on event id). */
export function decodeCursor(raw: string | undefined): Cursor {
  if (!raw || raw.length > MAX_CURSOR_CHARS || !raw.startsWith("c1.")) return EMPTY();
  try {
    const parsed = CursorSchema.safeParse(JSON.parse(Buffer.from(raw.slice(3), "base64url").toString("utf8")));
    return parsed.success ? (parsed.data as Cursor) : EMPTY();
  } catch {
    return EMPTY();
  }
}

const EMPTY = (): Cursor => ({ p: 0, s: {} });

function b64json(prefix: string, v: unknown): string {
  return `${prefix}${Buffer.from(JSON.stringify(v)).toString("base64url")}`;
}

/** Snapshot bases for "c2." cursors, bounded LRU, scoped to their project. */
export class CursorSnapshots {
  private readonly bases = new Map<string, { projectId: string; s: Record<string, [number, number]> }>();
  constructor(private readonly max = MAX_SNAPSHOTS) {}

  save(projectId: string, s: Record<string, [number, number]>): string {
    const id = randomBytes(16).toString("hex");
    this.bases.set(id, { projectId, s: { ...s } });
    while (this.bases.size > this.max) this.bases.delete(this.bases.keys().next().value!);
    return id;
  }

  get(projectId: string, id: string): Record<string, [number, number]> | null {
    const b = this.bases.get(id);
    if (!b || b.projectId !== projectId) return null;
    this.bases.delete(id); // refresh LRU position
    this.bases.set(id, b);
    return b.s;
  }

  /** Decodes either wire form; anything unknown restarts from the beginning. */
  decode(projectId: string, raw: string | undefined): Cursor {
    if (!raw || raw.length > MAX_CURSOR_CHARS) return EMPTY();
    if (raw.startsWith("c1.")) return decodeCursor(raw);
    if (!raw.startsWith("c2.")) return EMPTY();
    try {
      const r = RefCursorSchema.safeParse(JSON.parse(Buffer.from(raw.slice(3), "base64url").toString("utf8")));
      if (!r.success) return EMPTY();
      const base = this.get(projectId, r.data.b);
      if (!base) return EMPTY();
      return { p: r.data.p, s: { ...base, ...(r.data.s as Cursor["s"]) } };
    } catch {
      return EMPTY();
    }
  }

  /**
   * One encoder per stream connection, so each keeps its own base and deltas stay small.
   *
   * `changed` names the one session whose seq moved since the previous call
   * (or "p" for the project stream). With it the encoder updates its delta in
   * O(1) instead of rescanning every session, so a replay over many sessions
   * stays linear (follow-up 2). Without it (first item of a batch, or any
   * caller that does not know) it rescans and resynchronises.
   */
  encoder(projectId: string): CursorEncoder {
    let base: { id: string; s: Record<string, [number, number]> } | null = null;
    let delta = new Map<string, [number, number]>();
    let small = true; // whether the full cursor may still fit inline
    const rebase = (c: Cursor) => {
      base = { id: this.save(projectId, c.s), s: { ...c.s } };
      delta = new Map();
      return b64json("c2.", { b: base.id, p: c.p, s: {} });
    };
    const ref = (c: Cursor) => b64json("c2.", { b: base!.id, p: c.p, s: Object.fromEntries(delta) });
    return (c, changed) => {
      if (changed === undefined || small) {
        const wasSmall = small;
        const full = encodeCursor(c);
        if (full.length <= INLINE_CURSOR_CHARS) {
          small = true;
          return full;
        }
        small = false;
        // No hint, or the delta was not tracked while the cursor was inline: rescan once.
        if (changed === undefined || wasSmall || !base || !this.bases.has(base.id)) {
          if (!base || !this.bases.has(base.id)) return rebase(c);
          // Resynchronise the delta with a full scan.
          delta = new Map();
          for (const [k, v] of Object.entries(c.s)) {
            const b = base.s[k];
            if (!b || b[0] !== v[0] || b[1] !== v[1]) delta.set(k, v);
          }
          const out = ref(c);
          return out.length <= MAX_DELTA_CHARS + 64 ? out : rebase(c);
        }
      }
      if (!base || !this.bases.has(base.id)) return rebase(c);
      if (changed !== "p") {
        const v = c.s[changed];
        const b = base.s[changed];
        if (v && (!b || b[0] !== v[0] || b[1] !== v[1])) delta.set(changed, v);
        else delta.delete(changed);
      }
      // Each entry is about 60 characters once encoded; rebase before the delta outgrows its budget.
      if (delta.size * 64 > MAX_DELTA_CHARS) return rebase(c);
      return ref(c);
    };
  }
}

export type CursorEncoder = (c: Cursor, changed?: string) => string;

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
  /** The cursor key this stream moves: "p" or its session id. */
  key: string;
  apply: (c: Cursor, e: EventEnvelope) => void;
}

/** Min-heap of stream heads by (recordedAt of the next event, stream order): ties keep the old first-stream-wins order. */
class HeadHeap {
  private readonly a: Array<{ h: Head; order: number }> = [];
  get size(): number {
    return this.a.length;
  }
  private less(x: { h: Head; order: number }, y: { h: Head; order: number }): boolean {
    const ex = x.h.events[x.h.i]!.recordedAt;
    const ey = y.h.events[y.h.i]!.recordedAt;
    return ex < ey || (ex === ey && x.order < y.order);
  }
  peek() {
    return this.a[0];
  }
  push(v: { h: Head; order: number }): void {
    this.a.push(v);
    let i = this.a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(this.a[i]!, this.a[p]!)) break;
      [this.a[i], this.a[p]] = [this.a[p]!, this.a[i]!];
      i = p;
    }
  }
  pop(): void {
    const last = this.a.pop()!;
    if (this.a.length > 0) {
      this.a[0] = last;
      this.down(0);
    }
  }
  /** The top's head advanced: restore heap order. */
  replaceTop(v: { h: Head; order: number }): void {
    this.a[0] = v;
    this.down(0);
  }
  private down(i: number): void {
    const n = this.a.length;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < n && this.less(this.a[l]!, this.a[m]!)) m = l;
      if (r < n && this.less(this.a[r]!, this.a[m]!)) m = r;
      if (m === i) return;
      [this.a[i], this.a[m]] = [this.a[m]!, this.a[i]!];
      i = m;
    }
  }
}

export class ProjectFeed {
  private readonly readProject: ReadProjectStream;
  readonly cursors = new CursorSnapshots();

  constructor(private readonly store: CommanderStore) {
    this.readProject = projectStreamReader(store);
  }

  /**
   * Events after `cursor`, merged across streams in recordedAt order while
   * preserving each stream's own seq order. `more` is true when some stream
   * hit the batch limit and the caller should call again.
   */
  async collect(
    projectId: ProjectIdT,
    cursor: Cursor,
    encode: CursorEncoder = encodeCursor,
    perStream = 200,
    maxItems = 2000,
  ): Promise<{ items: FeedItem[]; more: boolean; cursor: Cursor }> {
    const heads: Head[] = [];
    let more = false;
    const proj = await this.readProject(projectId, cursor.p, perStream);
    if (proj.length === perStream) more = true;
    heads.push({ events: proj, i: 0, key: "p", apply: (c, e) => void (c.p = e.seq) });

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
      heads.push({ events: ev, i: 0, key: s, apply: (c, e) => void (c.s[s] = [e.seq, c.s[s]?.[1] ?? 0]) });
      heads.push({ events: msgs, i: 0, key: s, apply: (c, e) => void (c.s[s] = [c.s[s]?.[0] ?? 0, e.seq]) });
    }

    // k-way merge with a heap: O(events log streams), not O(events x streams).
    const cur: Cursor = { p: cursor.p, s: { ...cursor.s } };
    const items: FeedItem[] = [];
    const heap = new HeadHeap();
    heads.forEach((h, order) => h.events.length > 0 && heap.push({ h, order }));
    let first = true;
    while (heap.size > 0) {
      if (items.length >= maxItems) {
        more = true; // capped: the caller writes these, then asks again from `cur`
        break;
      }
      const top = heap.peek()!;
      const e = top.h.events[top.h.i++]!;
      if (top.h.i < top.h.events.length) heap.replaceTop(top);
      else heap.pop();
      top.h.apply(cur, e);
      // Each SSE id is a self-contained resume point.
      items.push({ event: e, cursor: first ? encode(cur) : encode(cur, top.h.key) });
      first = false;
    }
    return { items, more, cursor: cur };
  }
}
