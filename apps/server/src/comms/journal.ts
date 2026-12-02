import { createHash } from "node:crypto";
import type { AppendLog, FileStore } from "@aicommander/filestore";
import { z } from "zod";

/*
 * The message journal: the authoritative record of every message Commander carries between the owner,
 * external advisors and native agent sessions, and of each step of its delivery. Append-only and
 * fsynced (FileStore's checksummed logs), one writer (Commander). The current state of every message is
 * a fold of these events, so a restart recovers pending messages, wake attempts whose outcome was not
 * recorded, and every receiver's read position.
 *
 * Bounded: when the active segment grows past `compactBytes`, the events still needed (unfinished
 * messages, plus finished ones inside the retention window) are copied into a new segment, a pointer
 * file is switched atomically, and the old segment is removed. A crash at any point leaves either the
 * old or the new segment authoritative, never a mix.
 */

export const Sender = z.strictObject({
  kind: z.enum(["owner", "advisor", "agent", "service"]),
  /** Authenticated principal: owner id, "mcp:<oauth client>", agent id, service name. Never taken from message text. */
  id: z.string().min(1).max(160),
  name: z.string().min(1).max(120),
  /** An advisor sending as the owner under the owner's delegation (comms/delegation.ts), checked by the server. */
  delegation: z.strictObject({ id: z.string().regex(/^dlg_[0-9a-f]{16}$/), by: z.string().max(120) }).optional(),
});
export type Sender = z.infer<typeof Sender>;

export const COMMS_ID = /^cm_[0-9A-HJKMNP-TV-Z]{26}$/;
const Id = z.string().regex(COMMS_ID);
const At = z.string().max(40);

export const ActionState = z.enum(["accepted", "in_progress", "blocked", "done", "declined"]);
export type ActionState = z.infer<typeof ActionState>;

export const CommsEvent = z.discriminatedUnion("t", [
  z.strictObject({
    t: z.literal("submitted"),
    at: At,
    id: Id,
    /** Idempotency key as the sender gave it, and a hash of the content it covers. */
    key: z.string().min(1).max(200),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    projectId: z.string().max(80),
    from: Sender,
    to: z.strictObject({ agentId: z.string().max(40), name: z.string().max(64) }),
    text: z.string().min(1).max(32 * 1024),
    /** message: information or a question. request: asks the receiver to do something (tracked separately). */
    kind: z.enum(["message", "request"]),
    action: z.string().max(500).optional(),
    replyTo: Id.optional(),
    /** critical: owner controls and security; high: expedited; normal (default); low: whenever convenient. */
    priority: z.enum(["critical", "high", "normal", "low"]).optional(),
    /** Related task or instruction references (task ids, PR numbers), as the sender gave them. */
    refs: z.array(z.string().min(1).max(80)).max(5).optional(),
    /** After this time an unread message is closed as expired instead of being delivered. */
    expiresAt: At.optional(),
  }),
  z.strictObject({ t: z.literal("mirrored"), at: At, id: Id, logMessageId: z.string().max(40) }),
  /** A wake is about to be typed into the receiver's session (intent first, then its result). */
  z.strictObject({ t: z.literal("wake"), at: At, wakeId: z.string().regex(/^wk_[0-9a-f]{16}$/), agentId: z.string().max(40), generation: z.int().min(0), ids: z.array(Id).min(1).max(200) }),
  z.strictObject({
    t: z.literal("wake_result"),
    at: At,
    wakeId: z.string().regex(/^wk_[0-9a-f]{16}$/),
    /** submitted: the fixed wake line was seen in the input box and Enter was pressed. not_typed: nothing was typed. uncertain: outcome unknown (crash, verification failed). */
    result: z.enum(["submitted", "not_typed", "uncertain"]),
    reason: z.string().max(300),
  }),
  /** The receiver's own authenticated runtime read the message: the receiver acknowledgment. */
  /**
   * The receiver's runtime was told, through Commander's lifecycle hooks, that messages wait (after a tool
   * call, at the end of a turn, at start): nothing was typed. Delivery into its context, not its read.
   */
  z.strictObject({ t: z.literal("notified"), at: At, ids: z.array(Id).min(1).max(200), agentId: z.string().max(40), generation: z.int().min(0), via: z.enum(["post_tool", "stop", "session_start", "prompt"]) }),
  z.strictObject({ t: z.literal("received"), at: At, id: Id, agentId: z.string().max(40), generation: z.int().min(0), via: z.enum(["inbox", "hook"]) }),
  z.strictObject({ t: z.literal("replied"), at: At, id: Id, replyId: Id }),
  z.strictObject({ t: z.literal("action"), at: At, id: Id, state: ActionState, note: z.string().max(2000).optional(), evidence: z.string().max(2000).optional(), by: z.string().max(40) }),
  z.strictObject({ t: z.literal("failed"), at: At, id: Id, reason: z.string().max(300) }),
  /** Withdrawn by its sender or the owner before the receiver read it. */
  z.strictObject({ t: z.literal("cancelled"), at: At, id: Id, by: z.string().max(160), reason: z.string().max(300).optional() }),
  /** Not read before its expiry (its own expiresAt, or the journal's unread limit). */
  z.strictObject({ t: z.literal("expired"), at: At, id: Id, reason: z.string().max(300) }),
]);
export type CommsEvent = z.infer<typeof CommsEvent>;
type Submitted = Extract<CommsEvent, { t: "submitted" }>;

export type DeliveryStatus =
  /** Persisted; no delivery step yet. */
  | "stored"
  /** Waiting: the receiver is busy, switching, at a prompt, not connected, or on HOLD (see `waitReason`). */
  | "queued"
  /** The receiver was woken; its read has not arrived yet. */
  | "woken"
  /** The outcome of a wake is not known (crash or failed check): reconciled before anything is typed again. */
  | "uncertain"
  /** The receiver's runtime read it (receiver acknowledgment). */
  | "received"
  /** The receiver answered it (a correlated reply exists). */
  | "replied"
  | "failed"
  /** Withdrawn by its sender or the owner before it was read. */
  | "cancelled"
  /** Not read before it expired. */
  | "expired";

export type Priority = "critical" | "high" | "normal" | "low";

/** A message that will not be delivered any more (failed, cancelled or expired). */
export const isClosed = (m: { status: DeliveryStatus }) => m.status === "failed" || m.status === "cancelled" || m.status === "expired";

export interface MessageState {
  id: string;
  key: string;
  hash: string;
  projectId: string;
  from: Sender;
  to: { agentId: string; name: string };
  text: string;
  kind: "message" | "request";
  action?: string | undefined;
  replyTo?: string | undefined;
  priority: Priority;
  refs?: string[] | undefined;
  expiresAt?: string | undefined;
  /** The conversation it belongs to: its own id, or the correlation id of the message it answers. */
  correlationId: string;
  submittedAt: string;
  mirrored: boolean;
  status: DeliveryStatus;
  /** Wake attempts so far and the last one's result. */
  wakes: number;
  lastWake?: { wakeId: string; at: string; generation: number; result: "pending" | "submitted" | "not_typed" | "uncertain"; reason?: string };
  receivedAt?: string;
  receivedGeneration?: number;
  replies: string[];
  repliedAt?: string;
  actionState?: ActionState;
  actionNote?: string;
  actionAt?: string;
  /** First time the receiver accepted (or started) the requested action; when it reported it done, with evidence. */
  acceptedAt?: string;
  completedAt?: string;
  completionEvidence?: string;
  cancelledAt?: string;
  cancelledBy?: string;
  /** Told through the receiver's hooks (no typing): how often, and the last time. */
  notices?: number;
  notifiedAt?: string;
  failedReason?: string;
  /** Not journaled: why it waits right now (set by the dispatcher on each pass). */
  waitReason?: string;
}

export function contentHash(input: { from: Sender; to: { agentId: string }; text: string; kind: string; action?: string | undefined; replyTo?: string | undefined }): string {
  return createHash("sha256")
    .update(JSON.stringify([input.from.kind, input.from.id, input.to.agentId, input.kind, input.action ?? null, input.replyTo ?? null, input.text]))
    .digest("hex");
}

/** Deterministic message id from the sender's principal and its idempotency key. */
export function commsId(senderId: string, key: string): string {
  const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const d = createHash("sha256").update(`comms:${senderId}:${key}`).digest();
  let body = "";
  for (let i = 0; i < 26; i++) body += CROCKFORD[d[i]! % 32];
  return `cm_${body}`;
}

/** Applies one event to the state (pure). */
export function apply(state: Map<string, MessageState>, wakes: Map<string, string[]>, e: CommsEvent): void {
  switch (e.t) {
    case "submitted": {
      if (state.has(e.id)) return;
      const s: Submitted = e;
      state.set(e.id, {
        id: s.id,
        key: s.key,
        hash: s.hash,
        projectId: s.projectId,
        from: s.from,
        to: s.to,
        text: s.text,
        kind: s.kind,
        action: s.action,
        replyTo: s.replyTo,
        priority: s.priority ?? "normal",
        refs: s.refs,
        expiresAt: s.expiresAt,
        correlationId: (s.replyTo && state.get(s.replyTo)?.correlationId) || s.replyTo || s.id,
        submittedAt: s.at,
        mirrored: false,
        status: "stored",
        wakes: 0,
        replies: [],
      });
      return;
    }
    case "mirrored": {
      const m = state.get(e.id);
      if (m) m.mirrored = true;
      return;
    }
    case "wake": {
      wakes.set(e.wakeId, e.ids);
      for (const id of e.ids) {
        const m = state.get(id);
        if (!m) continue;
        m.wakes++;
        m.lastWake = { wakeId: e.wakeId, at: e.at, generation: e.generation, result: "pending" };
        if (m.status === "stored" || m.status === "queued" || m.status === "uncertain" || m.status === "woken") m.status = "woken";
      }
      return;
    }
    case "wake_result": {
      for (const id of wakes.get(e.wakeId) ?? []) {
        const m = state.get(id);
        if (!m || m.lastWake?.wakeId !== e.wakeId) continue;
        m.lastWake = { ...m.lastWake, result: e.result, reason: e.reason };
        if (m.status === "woken") m.status = e.result === "submitted" ? "woken" : e.result === "uncertain" ? "uncertain" : "queued";
      }
      return;
    }
    case "notified": {
      for (const id of e.ids) {
        const m = state.get(id);
        if (!m || m.receivedAt || isClosed(m)) continue;
        m.notices = (m.notices ?? 0) + 1;
        m.notifiedAt = e.at;
        if (m.status === "stored" || m.status === "queued") m.status = "woken";
      }
      return;
    }
    case "received": {
      const m = state.get(e.id);
      if (!m || m.receivedAt) return;
      m.receivedAt = e.at;
      m.receivedGeneration = e.generation;
      if (m.status !== "replied" && m.status !== "failed") m.status = "received";
      return;
    }
    case "replied": {
      const m = state.get(e.id);
      if (!m) return;
      if (!m.replies.includes(e.replyId)) m.replies.push(e.replyId);
      m.repliedAt ??= e.at;
      m.receivedAt ??= e.at;
      if (m.status !== "failed") m.status = "replied";
      return;
    }
    case "action": {
      const m = state.get(e.id);
      if (!m) return;
      m.actionState = e.state;
      m.actionAt = e.at;
      if (e.note !== undefined) m.actionNote = e.note;
      if ((e.state === "accepted" || e.state === "in_progress" || e.state === "done") && !m.acceptedAt) m.acceptedAt = e.at;
      if (e.state === "done") {
        m.completedAt = e.at;
        if (e.evidence !== undefined) m.completionEvidence = e.evidence;
      }
      m.receivedAt ??= e.at;
      if (m.status === "stored" || m.status === "queued" || m.status === "woken" || m.status === "uncertain") m.status = "received";
      return;
    }
    case "failed": {
      const m = state.get(e.id);
      if (!m) return;
      m.failedReason = e.reason;
      m.status = "failed";
      return;
    }
    case "cancelled": {
      const m = state.get(e.id);
      if (!m || m.receivedAt) return;
      m.cancelledAt = e.at;
      m.cancelledBy = e.by;
      if (e.reason !== undefined) m.failedReason = e.reason;
      m.status = "cancelled";
      return;
    }
    case "expired": {
      const m = state.get(e.id);
      if (!m || m.receivedAt) return;
      m.failedReason = e.reason;
      m.status = "expired";
      return;
    }
  }
}

/** Wakes whose result was never written (Commander stopped in between): their outcome is unknown. */
export function pendingWakes(state: Map<string, MessageState>): string[] {
  const out = new Set<string>();
  for (const m of state.values()) if (m.lastWake?.result === "pending") out.add(m.lastWake.wakeId);
  return [...out];
}

const Pointer = z.strictObject({ schemaVersion: z.literal(1), segment: z.int().min(1) });
const DIR = ["system", "comms"];

export interface JournalOptions {
  /** Compact the active segment once it is larger than this (default 8 MiB). */
  compactBytes?: number;
  /** Keep finished messages this long after their last event (default 14 days). */
  retainMs?: number;
  /** At most this many finished messages are kept through a compaction (default 5000). */
  retainFinished?: number;
  now?: () => number;
}

export class CommsJournal {
  readonly state = new Map<string, MessageState>();
  private readonly wakes = new Map<string, string[]>();
  private readonly events: CommsEvent[] = [];

  /** Every journaled event that concerns one message, in order (its wakes and their results, hook notices). */
  eventsOf(id: string): CommsEvent[] {
    const wakes = new Set<string>();
    const out: CommsEvent[] = [];
    for (const e of this.events) {
      if (e.t === "wake") {
        if (e.ids.includes(id)) {
          wakes.add(e.wakeId);
          out.push(e);
        }
      } else if (e.t === "wake_result") {
        if (wakes.has(e.wakeId)) out.push(e);
      } else if (e.t === "notified") {
        if (e.ids.includes(id)) out.push(e);
      } else if (e.id === id) out.push(e);
    }
    return out;
  }
  private log!: AppendLog<CommsEvent>;
  private segment = 1;
  /** Wake ids whose outcome was unknown at load (reconciled by the dispatcher). */
  interrupted: string[] = [];

  private constructor(
    private readonly files: FileStore,
    private readonly opts: Required<JournalOptions>,
  ) {}

  static async open(files: FileStore, opts: JournalOptions = {}): Promise<CommsJournal> {
    const j = new CommsJournal(files, {
      compactBytes: opts.compactBytes ?? 8 * 1024 * 1024,
      retainMs: opts.retainMs ?? 14 * 86_400_000,
      retainFinished: opts.retainFinished ?? 5000,
      now: opts.now ?? Date.now,
    });
    const ptr = await files.readJson([...DIR, "current.json"], Pointer);
    j.segment = ptr?.segment ?? 1;
    // Any other segment is either compacted away (older) or an unfinished compaction (newer).
    for (const name of await files.listFiles(DIR)) {
      const m = /^journal-(\d+)\.jsonl$/.exec(name);
      if (m && Number(m[1]) !== j.segment) await files.removeFile([...DIR, name]);
    }
    j.log = (await files.openLog([...DIR, j.segmentName(j.segment)], CommsEvent, { create: true }))!;
    for (const r of j.log.all()) j.applyOne(r.data);
    if (!ptr) await files.writeJson([...DIR, "current.json"], Pointer, { schemaVersion: 1, segment: j.segment });
    // Recorded, not guessed: the outcome of a wake interrupted by a stop is "uncertain" until reconciled.
    j.interrupted = pendingWakes(j.state);
    for (const wakeId of j.interrupted) {
      await j.append({ t: "wake_result", at: new Date(j.opts.now()).toISOString(), wakeId, result: "uncertain", reason: "Commander stopped before this wake's outcome was recorded" });
    }
    return j;
  }

  private segmentName(n: number): string {
    return `journal-${n}.jsonl`;
  }

  private applyOne(e: CommsEvent): void {
    this.events.push(e);
    apply(this.state, this.wakes, e);
  }

  /** Appends (fsynced) then applies. Serialized by the caller's mutex. */
  async append(e: CommsEvent): Promise<void> {
    const parsed = CommsEvent.parse(e);
    await this.files.mutex.run("comms:journal", async () => {
      await this.log.append(() => parsed);
      this.applyOne(parsed);
      if (this.log.byteSize > this.compactAt()) await this.compactLocked();
    });
  }

  /**
   * Appends a "submitted" event only if no message with that id exists, as one step under the journal
   * lock: two concurrent submissions with one key cannot both land. Returns the stored message.
   */
  async submitOnce(e: Extract<CommsEvent, { t: "submitted" }>): Promise<{ inserted: boolean; message: MessageState }> {
    const parsed = CommsEvent.parse(e) as Extract<CommsEvent, { t: "submitted" }>;
    return this.files.mutex.run("comms:journal", async () => {
      const prior = this.state.get(parsed.id);
      if (prior) return { inserted: false, message: prior };
      await this.log.append(() => parsed);
      this.applyOne(parsed);
      if (this.log.byteSize > this.compactAt()) await this.compactLocked();
      return { inserted: true, message: this.state.get(parsed.id)! };
    });
  }

  /** Compact when the segment is past the threshold and has at least doubled since the last compaction. */
  private compactAt(): number {
    return Math.max(this.opts.compactBytes, 2 * this.keptBytes);
  }
  private keptBytes = 0;

  get bytes(): number {
    return this.log.byteSize;
  }

  async compact(): Promise<void> {
    await this.files.mutex.run("comms:journal", () => this.compactLocked());
  }

  private lastActivity(m: MessageState): number {
    return Math.max(...[m.submittedAt, m.receivedAt, m.repliedAt, m.actionAt, m.lastWake?.at].filter((x): x is string => !!x).map((x) => Date.parse(x) || 0));
  }

  /** Which messages a compaction keeps: every unfinished one, and the most recent finished ones within retention. */
  private retained(): Set<string> {
    const now = this.opts.now();
    const keep = new Set<string>();
    const finished: MessageState[] = [];
    for (const m of this.state.values()) {
      // A message to a person or client (an answer to the owner or an advisor) is a record, not a delivery.
      const toPerson = m.to.agentId.startsWith("principal:");
      const done = toPerson || m.status === "replied" || isClosed(m) || (m.status === "received" && (m.kind === "message" || m.actionState === "done" || m.actionState === "declined"));
      if (!done) keep.add(m.id);
      else if (now - this.lastActivity(m) < this.opts.retainMs) finished.push(m);
    }
    finished.sort((a, b) => this.lastActivity(b) - this.lastActivity(a));
    for (const m of finished.slice(0, this.opts.retainFinished)) keep.add(m.id);
    // A kept reply keeps the message it answers (correlation stays readable).
    for (const id of [...keep]) {
      const r = this.state.get(id)?.replyTo;
      if (r && this.state.has(r)) keep.add(r);
    }
    return keep;
  }

  private async compactLocked(): Promise<void> {
    const keep = this.retained();
    const next = this.segment + 1;
    const seg = [...DIR, this.segmentName(next)];
    await this.files.removeFile(seg); // leftover of an earlier interrupted compaction
    const log = (await this.files.openLog(seg, CommsEvent, { create: true }))!;
    const kept: CommsEvent[] = [];
    const keptWakes = new Set<string>();
    for (const e of this.events) {
      if (e.t === "wake") {
        const ids = e.ids.filter((i) => keep.has(i));
        if (!ids.length) continue;
        keptWakes.add(e.wakeId);
        kept.push({ ...e, ids });
      } else if (e.t === "wake_result") {
        if (keptWakes.has(e.wakeId)) kept.push(e);
      } else if (e.t === "notified") {
        const ids = e.ids.filter((i) => keep.has(i));
        if (ids.length) kept.push({ ...e, ids });
      } else if (keep.has(e.id)) kept.push(e);
    }
    for (const e of kept) await log.append(() => e);
    this.keptBytes = log.byteSize;
    await this.files.writeJson([...DIR, "current.json"], Pointer, { schemaVersion: 1, segment: next });
    const old = [...DIR, this.segmentName(this.segment)];
    this.log = log;
    this.segment = next;
    await this.files.closeLog(old);
    await this.files.removeFile(old);
    // Rebuild the in-memory fold from what was kept: every kept message has all of its events.
    this.state.clear();
    this.wakes.clear();
    this.events.length = 0;
    for (const e of kept) this.applyOne(e);
  }
}
