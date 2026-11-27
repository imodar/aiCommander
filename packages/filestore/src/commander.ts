import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  type ActorRef,
  AppendMessageInput,
  CreateProjectInput,
  type DeliveryState,
  EventEnvelope,
  type EventOf,
  type Message,
  type MessageId,
  newId,
  nowTimestamp,
  OpenSessionInput,
  Project,
  type ProjectId,
  ProjectId as ProjectIdSchema,
  SCHEMA_VERSION,
  Session,
  type SessionId,
  SessionId as SessionIdSchema,
  SessionStatus as SessionStatusSchema,
  type SessionStatus,
  type WriteClass,
  decideWrite,
  effectiveStatus,
  STREAM_EVENT_TYPES,
  type StreamName,
  streamKind,
  streams,
  type CorrelationId,
  type CreateProjectInput as CreateProjectInputT,
  type OpenSessionInput as OpenSessionInputT,
  type AppendMessageInput as AppendMessageInputT,
} from "@aicommander/contracts";
import { StoreError, isStoreError } from "./errors";
import type { AppendLog, LogRecord } from "./log";
import { FileStore, type FileStoreOptions, type OpenReport } from "./store";

/*
 * On-disk layout (under the data root, see ARCHITECTURE.md "File storage"):
 *
 *   system/locks/writer.<gen>.lock             exclusive single-writer lock (generation files)
 *   system/quarantine/                         preserved torn/corrupt bytes
 *   projects/<prj>/events/project.jsonl        AUTHORITATIVE  stream project/<prj>
 *   projects/<prj>/project.json                projection (rebuildable)
 *   projects/<prj>/sessions/<ses>/events.jsonl   AUTHORITATIVE  session lifecycle
 *   projects/<prj>/sessions/<ses>/messages.jsonl AUTHORITATIVE  messages
 *   projects/<prj>/sessions/<ses>/session.json   projection (rebuildable)
 *   projects/<prj>/brain|checkpoints/<name>.md   Markdown documents
 *
 * Commit boundary: every command appends exactly one event to exactly one
 * log and is acknowledged after that append is fsynced. Projections are
 * written afterwards and carry `projectedThrough`; if a crash lands between
 * the two, the projection is behind and is rebuilt by deterministic replay.
 */

const ProjectSnapshot = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("project"),
  projectedThrough: z.strictObject({ project: z.int().min(1) }),
  value: Project,
});
type ProjectSnapshot = z.infer<typeof ProjectSnapshot>;

const SessionSnapshot = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("session"),
  projectedThrough: z.strictObject({ events: z.int().min(1), messages: z.int().min(0) }),
  value: Session,
});
type SessionSnapshot = z.infer<typeof SessionSnapshot>;

export interface RecoveryReport extends OpenReport {
  projectionsRebuilt: string[];
  /** Directories with an empty/missing authoritative log: interrupted creates, ignored. */
  incompleteCreates: string[];
}

export interface AppendMessageResult {
  message: Message;
  event: EventOf<"message.appended">;
  /** true when this was an idempotent retry of an already-stored message. */
  duplicate: boolean;
}

type Envelope = EventEnvelope;

export interface OperationState {
  intent: EventOf<"operation.intent">;
  /** pending = intent recorded, no result yet (after a crash: effect unknown, reconcile). */
  outcome: "pending" | "succeeded" | "failed" | "unknown";
  result?: EventOf<"operation.result">;
}
const DOC_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,100}\.md$/;

/** Hash of the client-controlled fields only, so an idempotent retry matches the stored record. */
function contentHash(m: Pick<Message, "sender" | "recipients" | "kind" | "content" | "taskRefs" | "resourceRefs"> & { correlationId?: CorrelationId | undefined }): string {
  const { sender, recipients, kind, content, correlationId, taskRefs, resourceRefs } = m;
  return createHash("sha256")
    .update(stableStringify({ sender, recipients, kind, content, correlationId, taskRefs, resourceRefs }))
    .digest("hex");
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

function parseOrThrow<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const res = schema.safeParse(value);
  if (!res.success) throw new StoreError("VALIDATION", `invalid ${what}`, { issues: res.error.issues.slice(0, 5) });
  return res.data;
}

/** Drop undefined optional keys so strict schemas + exactOptionalPropertyTypes agree with JSON. */
function compact<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

export class CommanderStore {
  private readonly messageIndex = new Map<SessionId, Map<MessageId, { seq: number; hash: string }>>();

  private constructor(
    readonly files: FileStore,
    readonly report: RecoveryReport,
  ) {}

  /**
   * Opens the store: acquires the writer lock, removes crash leftovers,
   * truncates+quarantines torn log tails, verifies every log, and rebuilds
   * stale projections. Refuses to open on corruption.
   */
  static async open(root: string, opts: FileStoreOptions = {}): Promise<CommanderStore> {
    const files = await FileStore.open(root, opts);
    const store = new CommanderStore(files, { ...files.report, projectionsRebuilt: [], incompleteCreates: [] });
    try {
      await store.recoverAll();
    } catch (e) {
      await files.close();
      throw e;
    }
    // logsTruncated is appended to as logs open; keep the same array reference.
    store.report.logsTruncated = files.report.logsTruncated;
    return store;
  }

  close(): Promise<void> {
    return this.files.close();
  }

  // ---- paths & logs -------------------------------------------------------

  private projectLogPath(p: ProjectId) {
    return ["projects", p, "events", "project.jsonl"];
  }
  private sessionDir(p: ProjectId, s: SessionId) {
    return ["projects", p, "sessions", s];
  }

  private eventCheck(stream: StreamName, projectId: ProjectId) {
    const allowed = STREAM_EVENT_TYPES[streamKind(stream)] as readonly string[];
    return (rec: LogRecord<Envelope>) => {
      const e = rec.data;
      if (e.seq !== rec.seq) throw new Error("envelope seq does not match log seq");
      if (e.stream !== stream) throw new Error("event belongs to another stream");
      if (e.projectId !== projectId) throw new Error("event belongs to another project");
      if (!allowed.includes(e.type)) throw new Error(`event type ${e.type} not allowed in stream`);
    };
  }

  private async log(segments: string[], stream: StreamName, projectId: ProjectId, create: boolean): Promise<AppendLog<Envelope> | null> {
    return this.files.openLog<Envelope>(segments, EventEnvelope, { create, check: this.eventCheck(stream, projectId) });
  }

  private async projectLog(p: ProjectId, create = false) {
    return this.log(this.projectLogPath(p), streams.project(p), p, create);
  }
  private async sessionEventsLog(p: ProjectId, s: SessionId, create = false) {
    return this.log([...this.sessionDir(p, s), "events.jsonl"], streams.sessionEvents(s), p, create);
  }
  private async sessionMessagesLog(p: ProjectId, s: SessionId, create = false) {
    return this.log([...this.sessionDir(p, s), "messages.jsonl"], streams.sessionMessages(s), p, create);
  }

  private envelope<T extends Envelope["type"]>(
    type: T,
    stream: StreamName,
    seq: number,
    projectId: ProjectId,
    actor: ActorRef,
    payload: EventOf<T>["payload"],
    extra: { correlationId?: CorrelationId | undefined; occurredAt?: string } = {},
  ): EventOf<T> {
    const now = nowTimestamp();
    return compact({
      schemaVersion: SCHEMA_VERSION,
      id: newId("event"),
      stream,
      seq,
      type,
      projectId,
      occurredAt: extra.occurredAt ?? now,
      recordedAt: now,
      actor,
      correlationId: extra.correlationId,
      payload,
    }) as unknown as EventOf<T>;
  }

  // ---- projections (pure folds) ------------------------------------------

  static foldProject(events: readonly Envelope[]): Project {
    let p: Project | null = null;
    for (const e of events) {
      if (e.type === "project.created") {
        p = compact({
          schemaVersion: SCHEMA_VERSION,
          ...e.payload,
          status: "active" as const,
          createdAt: e.recordedAt,
          updatedAt: e.recordedAt,
        });
      } else if (e.type === "project.updated" && p) {
        const cur: Project = p;
        p = compact({ ...cur, ...compact(e.payload), updatedAt: e.recordedAt }) as Project;
      }
    }
    if (!p) throw new StoreError("CORRUPT_LOG", "project stream does not start with project.created");
    return p;
  }

  static foldSession(projectId: ProjectId, events: readonly Envelope[], messageEvents: readonly Envelope[]): Session {
    let s: Session | null = null;
    for (const e of events) {
      if (e.type === "session.opened") {
        s = {
          schemaVersion: SCHEMA_VERSION,
          id: e.payload.id,
          projectId,
          title: e.payload.title,
          status: "open",
          createdBy: e.payload.createdBy,
          participants: e.payload.participants,
          runtimeBindings: [],
          messageCount: 0,
          createdAt: e.recordedAt,
          updatedAt: e.recordedAt,
        };
      } else if (s && e.type === "session.status_changed") {
        const cur: Session = s;
        s = { ...cur, status: e.payload.to, updatedAt: e.recordedAt };
      } else if (s && e.type === "session.closed") {
        const cur: Session = s; // legacy event from stores written before status_changed existed
        s = { ...cur, status: "closed", updatedAt: e.recordedAt };
      } else if (s && e.type === "session.runtime_bound") {
        const cur: Session = s;
        const { binding } = e.payload;
        const others = cur.runtimeBindings.filter((b) => !(b.runtime === binding.runtime && b.nativeSessionId === binding.nativeSessionId));
        s = { ...cur, runtimeBindings: [...others, binding], updatedAt: e.recordedAt };
      }
    }
    if (!s) throw new StoreError("CORRUPT_LOG", "session stream does not start with session.opened");
    for (const e of messageEvents) {
      if (e.type === "message.appended") {
        s.messageCount++;
        s.lastMessageAt = e.recordedAt;
        if (e.recordedAt > s.updatedAt) s.updatedAt = e.recordedAt;
      }
    }
    return s;
  }

  static foldMessages(messageEvents: readonly Envelope[]): Message[] {
    const byId = new Map<MessageId, Message>();
    for (const e of messageEvents) {
      if (e.type === "message.appended") byId.set(e.payload.message.id, e.payload.message);
      else if (e.type === "message.delivery_changed") {
        const m = byId.get(e.payload.messageId);
        if (m) byId.set(m.id, { ...m, deliveryState: e.payload.to });
      }
    }
    return [...byId.values()];
  }

  private async syncProjectProjection(p: ProjectId, log: AppendLog<Envelope>): Promise<Project> {
    const seg = ["projects", p, "project.json"];
    let snap: ProjectSnapshot | null = null;
    try {
      snap = await this.files.readJson(seg, ProjectSnapshot);
    } catch (e) {
      if (!isStoreError(e, "CORRUPT_SNAPSHOT")) throw e;
      await this.quarantineFile(seg);
    }
    if (snap && snap.projectedThrough.project === log.lastSeq) return snap.value;
    const value = CommanderStore.foldProject(log.all().map((r) => r.data));
    await this.files.writeJson(seg, ProjectSnapshot, { schemaVersion: SCHEMA_VERSION, kind: "project", projectedThrough: { project: log.lastSeq }, value });
    return value;
  }

  private async syncSessionProjection(
    p: ProjectId,
    s: SessionId,
    ev: AppendLog<Envelope>,
    msgs: AppendLog<Envelope> | null,
  ): Promise<{ session: Session; rebuilt: boolean }> {
    const seg = [...this.sessionDir(p, s), "session.json"];
    let snap: SessionSnapshot | null = null;
    try {
      snap = await this.files.readJson(seg, SessionSnapshot);
    } catch (e) {
      if (!isStoreError(e, "CORRUPT_SNAPSHOT")) throw e;
      await this.quarantineFile(seg);
    }
    const through = { events: ev.lastSeq, messages: msgs?.lastSeq ?? 0 };
    if (snap && snap.projectedThrough.events === through.events && snap.projectedThrough.messages === through.messages) {
      return { session: snap.value, rebuilt: false };
    }
    const value = CommanderStore.foldSession(p, ev.all().map((r) => r.data), msgs?.all().map((r) => r.data) ?? []);
    await this.files.writeJson(seg, SessionSnapshot, { schemaVersion: SCHEMA_VERSION, kind: "session", projectedThrough: through, value });
    return { session: value, rebuilt: true };
  }

  private async quarantineFile(seg: string[]): Promise<void> {
    const buf = await readFile(this.files.root.join(...seg));
    await this.files.quarantine(seg, buf, 0);
  }

  // ---- recovery -----------------------------------------------------------

  private async recoverAll(): Promise<void> {
    for (const dir of await this.files.listDir(["projects"])) {
      const pid = ProjectIdSchema.safeParse(dir);
      if (!pid.success) throw new StoreError("UNSAFE_PATH", "unexpected entry in projects/", { entry: dir });
      const p = pid.data;
      await this.files.mutex.run(`project:${p}`, async () => {
        const log = await this.projectLog(p);
        if (!log || log.lastSeq === 0) {
          this.report.incompleteCreates.push(`projects/${p}`);
          return;
        }
        const before = await this.files.readJson(["projects", p, "project.json"], ProjectSnapshot).catch(() => null);
        await this.syncProjectProjection(p, log);
        if (before?.projectedThrough.project !== log.lastSeq) this.report.projectionsRebuilt.push(`projects/${p}/project.json`);
      });
      for (const sdir of await this.files.listDir(["projects", p, "sessions"])) {
        const sid = SessionIdSchema.safeParse(sdir);
        if (!sid.success) throw new StoreError("UNSAFE_PATH", "unexpected entry in sessions/", { entry: sdir });
        const s = sid.data;
        await this.files.mutex.run(`session:${s}`, async () => {
          const ev = await this.sessionEventsLog(p, s);
          if (!ev || ev.lastSeq === 0) {
            this.report.incompleteCreates.push(`projects/${p}/sessions/${s}`);
            return;
          }
          const msgs = await this.sessionMessagesLog(p, s);
          const { rebuilt } = await this.syncSessionProjection(p, s, ev, msgs);
          if (rebuilt) this.report.projectionsRebuilt.push(`projects/${p}/sessions/${s}/session.json`);
        });
      }
    }
  }

  // ---- projects -----------------------------------------------------------

  async createProject(input: CreateProjectInputT, actor: ActorRef): Promise<Project> {
    const data = parseOrThrow(CreateProjectInput, input, "project input");
    return this.files.mutex.run("projects:create", async () => {
      for (const existing of await this.listProjects()) {
        if (existing.slug === data.slug) throw new StoreError("CONFLICT", "slug already in use", { slug: data.slug });
      }
      const id = newId("project");
      return this.files.mutex.run(`project:${id}`, async () => {
        const log = (await this.projectLog(id, true))!;
        await log.append((seq) => this.envelope("project.created", streams.project(id), seq, id, actor, compact({ id, ...data })));
        this.files.crash?.("commit:after-log");
        return this.syncProjectProjection(id, log);
      });
    });
  }

  async getProject(id: ProjectId): Promise<Project | null> {
    parseOrThrow(ProjectIdSchema, id, "project id");
    return this.files.mutex.run(`project:${id}`, () => this.projectUnlocked(id));
  }

  /** Caller must hold the `project:<id>` mutex. */
  private async projectUnlocked(id: ProjectId): Promise<Project | null> {
    const log = await this.projectLog(id);
    if (!log || log.lastSeq === 0) return null;
    return this.syncProjectProjection(id, log);
  }

  /**
   * Run `fn` holding the project mutex, with the project's current state.
   * Status checks and the append they guard happen inside one critical
   * section, so a concurrent pause/archive cannot slip between them.
   * Lock order is always project -> session.
   */
  private withProject<T>(projectId: ProjectId, fn: (project: Project) => Promise<T>): Promise<T> {
    parseOrThrow(ProjectIdSchema, projectId, "project id");
    return this.files.mutex.run(`project:${projectId}`, async () => {
      const project = await this.projectUnlocked(projectId);
      if (!project) throw new StoreError("NOT_FOUND", "project not found", { projectId });
      return fn(project);
    });
  }

  async listProjects(): Promise<Project[]> {
    const out: Project[] = [];
    for (const dir of await this.files.listDir(["projects"])) {
      const pid = ProjectIdSchema.safeParse(dir);
      if (!pid.success) continue;
      const p = await this.getProject(pid.data);
      if (p) out.push(p);
    }
    return out;
  }

  async updateProject(
    id: ProjectId,
    changes: EventOf<"project.updated">["payload"],
    actor: ActorRef,
  ): Promise<Project> {
    return this.files.mutex.run(`project:${id}`, async () => {
      const log = await this.projectLog(id);
      if (!log || log.lastSeq === 0) throw new StoreError("NOT_FOUND", "project not found", { id });
      await log.append((seq) => this.envelope("project.updated", streams.project(id), seq, id, actor, compact(changes)));
      this.files.crash?.("commit:after-log");
      return this.syncProjectProjection(id, log);
    });
  }

  /** Ordered replay of the project stream (SSE reconnects): events with seq > afterSeq. */
  async readProjectStream(projectId: ProjectId, afterSeq = 0, limit = 500): Promise<Envelope[]> {
    parseOrThrow(ProjectIdSchema, projectId, "project id");
    return this.files.mutex.run(`project:${projectId}`, async () => {
      const log = await this.projectLog(projectId);
      return (log?.read(afterSeq, Math.min(limit, 5000)) ?? []).map((r) => r.data);
    });
  }

  // ---- operations (intent / result) ---------------------------------------

  /** Operation states indexed by operation id (never by synthetic keys). */
  private static operationStates(events: readonly Envelope[]): Map<string, OperationState> {
    const byOp = new Map<string, OperationState>();
    for (const e of events) {
      if (e.type === "operation.intent") byOp.set(e.payload.operationId, { intent: e, outcome: "pending" });
      else if (e.type === "operation.result") {
        const st = byOp.get(e.payload.operationId);
        if (st) byOp.set(e.payload.operationId, { ...st, outcome: e.payload.outcome, result: e });
      }
    }
    return byOp;
  }

  private static byIdempotencyKey(states: Map<string, OperationState>, key: string): OperationState | undefined {
    for (const st of states.values()) if (st.intent.payload.idempotencyKey === key) return st;
    return undefined;
  }

  /**
   * Record the intent to perform an external side effect, durably, BEFORE
   * performing it. If an intent with the same idempotency key already exists
   * (e.g. a retry after a crash) no new intent is written and the existing one
   * is returned with its state: the caller must reconcile a "pending" one
   * against the external system instead of performing the effect again.
   * Counts as a dispatch: refused while paused (unless authorized) or archived.
   */
  async beginOperation(
    projectId: ProjectId,
    input: { action: string; payloadHash: string; idempotencyKey: string; sessionId?: SessionId; dispatchAuthorized?: boolean },
    actor: ActorRef,
  ): Promise<{ operation: OperationState; existing: boolean }> {
    if (!/^[\x21-\x7e]{1,200}$/.test(input.idempotencyKey)) throw new StoreError("VALIDATION", "invalid idempotency key");
    return this.withProject(projectId, (project) => {
      const sid = input.sessionId;
      if (!sid) return this.beginOperationLocked(projectId, project, undefined, input, actor);
      return this.files.mutex.run(`session:${sid}`, async () => {
        const { ev, msgs } = await this.requireSessionLogs(projectId, sid);
        const { session } = await this.syncSessionProjection(projectId, sid, ev, msgs);
        return this.beginOperationLocked(projectId, project, session, input, actor);
      });
    });
  }

  /**
   * Checks, under the project and session locks, that a new provider call may be dispatched now.
   * Both statuses come from one consistent snapshot, so a pause or archive either happened before
   * (refused, with the reason) or after this decision. Returns null when dispatch is allowed.
   */
  async dispatchRefusal(projectId: ProjectId, sessionId: SessionId): Promise<string | null> {
    try {
      return await this.withProject(projectId, (project) =>
        this.files.mutex.run(`session:${sessionId}`, async () => {
          const { ev, msgs } = await this.requireSessionLogs(projectId, sessionId);
          const { session } = await this.syncSessionProjection(projectId, sessionId, ev, msgs);
          this.enforce(project, session, "dispatch");
          return null;
        }),
      );
    } catch (e) {
      if (e instanceof StoreError && (e.code === "CONFLICT" || e.code === "NOT_FOUND")) return e.message;
      throw e;
    }
  }

  private async beginOperationLocked(
    projectId: ProjectId,
    project: Project,
    session: Session | undefined,
    input: { action: string; payloadHash: string; idempotencyKey: string; sessionId?: SessionId; dispatchAuthorized?: boolean },
    actor: ActorRef,
  ): Promise<{ operation: OperationState; existing: boolean }> {
    {
      const log = (await this.projectLog(projectId))!;
      const prior = CommanderStore.byIdempotencyKey(CommanderStore.operationStates(log.all().map((r) => r.data)), input.idempotencyKey);
      if (prior) {
        if (prior.intent.payload.payloadHash !== input.payloadHash || prior.intent.payload.action !== input.action) {
          throw new StoreError("CONFLICT", "idempotency key reused for a different operation", { idempotencyKey: input.idempotencyKey });
        }
        return { operation: prior, existing: true };
      }
      this.enforce(project, session, "dispatch", input.dispatchAuthorized ? { dispatchAuthorized: true } : {});
      const operationId = newId("operation");
      const rec = await log.append((seq) =>
        this.envelope("operation.intent", streams.project(projectId), seq, projectId, actor, compact({
          operationId,
          action: input.action,
          payloadHash: input.payloadHash,
          idempotencyKey: input.idempotencyKey,
          sessionId: input.sessionId,
        })),
      );
      this.files.crash?.("commit:after-log");
      return { operation: { intent: rec.data as EventOf<"operation.intent">, outcome: "pending" as const }, existing: false };
    }
  }

  /** Record the observed outcome. "unknown" is a valid, honest outcome. Results are always accepted (late results). */
  async completeOperation(
    projectId: ProjectId,
    operationId: EventOf<"operation.intent">["payload"]["operationId"],
    outcome: "succeeded" | "failed" | "unknown",
    actor: ActorRef,
    detail?: string,
  ): Promise<OperationState> {
    return this.files.mutex.run(`project:${projectId}`, async () => {
      const log = await this.projectLog(projectId);
      if (!log || log.lastSeq === 0) throw new StoreError("NOT_FOUND", "project not found", { projectId });
      const states = CommanderStore.operationStates(log.all().map((r) => r.data));
      const st = states.get(operationId);
      if (!st) throw new StoreError("NOT_FOUND", "operation not found", { operationId });
      if (st.outcome === "succeeded" || st.outcome === "failed") throw new StoreError("CONFLICT", "operation already resolved", { operationId, outcome: st.outcome });
      const rec = await log.append((seq) =>
        this.envelope("operation.result", streams.project(projectId), seq, projectId, actor, compact({ operationId, outcome, detail })),
      );
      return { ...st, outcome, result: rec.data as EventOf<"operation.result"> };
    });
  }

  /** Intents without a definitive result: after a crash these need reconciliation, never blind replay. */
  async unresolvedOperations(projectId: ProjectId): Promise<OperationState[]> {
    return this.files.mutex.run(`project:${projectId}`, async () => {
      const log = await this.projectLog(projectId);
      if (!log) return [];
      return [...CommanderStore.operationStates(log.all().map((r) => r.data)).values()].filter((s) => s.outcome === "pending" || s.outcome === "unknown");
    });
  }

  // ---- markdown documents -------------------------------------------------

  async writeDocument(projectId: ProjectId, area: "brain" | "checkpoints", name: string, markdown: string): Promise<void> {
    if (!DOC_NAME.test(name)) throw new StoreError("UNSAFE_PATH", "invalid document name", { name: name.slice(0, 64) });
    if (!(await this.getProject(projectId))) throw new StoreError("NOT_FOUND", "project not found");
    await this.files.mutex.run(`doc:${projectId}/${area}/${name}`, () => this.files.writeText(["projects", projectId, area, name], markdown));
  }

  async listDocuments(projectId: ProjectId, area: "brain" | "checkpoints"): Promise<string[]> {
    parseOrThrow(ProjectIdSchema, projectId, "project id");
    return (await this.files.listFiles(["projects", projectId, area])).filter((n) => DOC_NAME.test(n));
  }

  async deleteDocument(projectId: ProjectId, area: "brain" | "checkpoints", name: string): Promise<boolean> {
    if (!DOC_NAME.test(name)) throw new StoreError("UNSAFE_PATH", "invalid document name", { name: name.slice(0, 64) });
    parseOrThrow(ProjectIdSchema, projectId, "project id");
    return this.files.mutex.run(`doc:${projectId}/${area}/${name}`, () => this.files.removeFile(["projects", projectId, area, name]));
  }

  async readDocument(projectId: ProjectId, area: "brain" | "checkpoints", name: string): Promise<string | null> {
    if (!DOC_NAME.test(name)) throw new StoreError("UNSAFE_PATH", "invalid document name", { name: name.slice(0, 64) });
    parseOrThrow(ProjectIdSchema, projectId, "project id");
    return this.files.readText(["projects", projectId, area, name]);
  }

  // ---- sessions -----------------------------------------------------------

  /** Applies the pause/archive rules from contracts/policy.ts. */
  private enforce(project: Project, session: Session | undefined, cls: WriteClass, opts: { dispatchAuthorized?: boolean } = {}): void {
    const status = effectiveStatus(project.status, session?.status);
    const d = decideWrite(status, cls, opts);
    if (!d.allowed) throw new StoreError("CONFLICT", d.reason ?? "write not allowed", { status, writeClass: cls });
  }

  async openSession(projectId: ProjectId, input: OpenSessionInputT, actor: ActorRef): Promise<Session> {
    const data = parseOrThrow(OpenSessionInput, input, "session input");
    return this.withProject(projectId, async (project) => {
      this.enforce(project, undefined, "conversation");
      return this.openSessionLocked(projectId, data, actor);
    });
  }

  private openSessionLocked(projectId: ProjectId, data: z.output<typeof OpenSessionInput>, actor: ActorRef): Promise<Session> {
    const id = newId("session");
    return this.files.mutex.run(`session:${id}`, async () => {
      const ev = (await this.sessionEventsLog(projectId, id, true))!;
      await ev.append((seq) =>
        this.envelope("session.opened", streams.sessionEvents(id), seq, projectId, actor, { id, title: data.title, createdBy: actor, participants: data.participants }),
      );
      this.files.crash?.("commit:after-log");
      return (await this.syncSessionProjection(projectId, id, ev, null)).session;
    });
  }

  private async requireSessionLogs(projectId: ProjectId, sessionId: SessionId) {
    parseOrThrow(ProjectIdSchema, projectId, "project id");
    parseOrThrow(SessionIdSchema, sessionId, "session id");
    const ev = await this.sessionEventsLog(projectId, sessionId);
    if (!ev || ev.lastSeq === 0) throw new StoreError("NOT_FOUND", "session not found", { projectId, sessionId });
    const msgs = await this.sessionMessagesLog(projectId, sessionId);
    return { ev, msgs };
  }

  async getSession(projectId: ProjectId, sessionId: SessionId): Promise<Session | null> {
    return this.files.mutex.run(`session:${sessionId}`, async () => {
      try {
        const { ev, msgs } = await this.requireSessionLogs(projectId, sessionId);
        return (await this.syncSessionProjection(projectId, sessionId, ev, msgs)).session;
      } catch (e) {
        if (isStoreError(e, "NOT_FOUND")) return null;
        throw e;
      }
    });
  }

  async listSessions(projectId: ProjectId): Promise<Session[]> {
    parseOrThrow(ProjectIdSchema, projectId, "project id");
    const out: Session[] = [];
    for (const dir of await this.files.listDir(["projects", projectId, "sessions"])) {
      const sid = SessionIdSchema.safeParse(dir);
      if (!sid.success) continue;
      const s = await this.getSession(projectId, sid.data);
      if (s) out.push(s);
    }
    return out;
  }

  closeSession(projectId: ProjectId, sessionId: SessionId, actor: ActorRef, reason?: string): Promise<Session> {
    return this.setSessionStatus(projectId, sessionId, "closed", actor, reason);
  }

  /** open <-> paused <-> archived, any -> closed. Closed is terminal. */
  async setSessionStatus(projectId: ProjectId, sessionId: SessionId, to: SessionStatus, actor: ActorRef, reason?: string): Promise<Session> {
    parseOrThrow(SessionStatusSchema, to, "session status");
    return this.files.mutex.run(`session:${sessionId}`, async () => {
      const { ev, msgs } = await this.requireSessionLogs(projectId, sessionId);
      const { session } = await this.syncSessionProjection(projectId, sessionId, ev, msgs);
      if (session.status === to) return session;
      if (session.status === "closed") throw new StoreError("CONFLICT", "session is closed", { sessionId });
      await ev.append((seq) =>
        this.envelope("session.status_changed", streams.sessionEvents(sessionId), seq, projectId, actor, compact({ sessionId, to, reason })),
      );
      this.files.crash?.("commit:after-log");
      return (await this.syncSessionProjection(projectId, sessionId, ev, msgs)).session;
    });
  }

  async bindRuntime(
    projectId: ProjectId,
    sessionId: SessionId,
    binding: EventOf<"session.runtime_bound">["payload"]["binding"],
    actor: ActorRef,
  ): Promise<Session> {
    return this.files.mutex.run(`session:${sessionId}`, async () => {
      const { ev, msgs } = await this.requireSessionLogs(projectId, sessionId);
      await ev.append((seq) => this.envelope("session.runtime_bound", streams.sessionEvents(sessionId), seq, projectId, actor, { sessionId, binding }));
      this.files.crash?.("commit:after-log");
      return (await this.syncSessionProjection(projectId, sessionId, ev, msgs)).session;
    });
  }

  // ---- messages -----------------------------------------------------------

  private indexFor(sessionId: SessionId, msgs: AppendLog<Envelope> | null) {
    let idx = this.messageIndex.get(sessionId);
    if (!idx) {
      idx = new Map();
      for (const r of msgs?.all() ?? []) {
        if (r.data.type !== "message.appended") continue;
        const m = r.data.payload.message;
        idx.set(m.id, { seq: r.seq, hash: contentHash(m) });
      }
      this.messageIndex.set(sessionId, idx);
    }
    return idx;
  }

  /**
   * Durably appends a message. Resolves after fsync: at that point the
   * message is acknowledged and survives a crash. Retrying with the same
   * `id` and same content returns the stored message (`duplicate: true`).
   */
  async appendMessage(projectId: ProjectId, sessionId: SessionId, input: AppendMessageInputT): Promise<AppendMessageResult> {
    const data = parseOrThrow(AppendMessageInput, input, "message input");
    // status/system messages tied to an earlier operation are late results; everything else is conversation.
    const cls: WriteClass = (data.kind === "status" || data.kind === "system") && data.correlationId ? "result" : "conversation";
    return this.withProject(projectId, (project) => this.files.mutex.run(`session:${sessionId}`, async () => {
      const { ev, msgs: existing } = await this.requireSessionLogs(projectId, sessionId);
      const msgs = existing ?? (await this.sessionMessagesLog(projectId, sessionId, true))!;
      const idx = this.indexFor(sessionId, msgs);
      const id = data.id ?? newId("message");
      const hash = contentHash(data);
      const prior = idx.get(id);
      if (prior) {
        if (prior.hash !== hash) throw new StoreError("CONFLICT", "message id reused with different content", { id });
        const rec = msgs.read(prior.seq - 1, 1)[0]!.data as EventOf<"message.appended">;
        const current = CommanderStore.foldMessages(msgs.all().map((r) => r.data)).find((m) => m.id === id)!;
        return { message: current, event: rec, duplicate: true };
      }
      const { session } = await this.syncSessionProjection(projectId, sessionId, ev, msgs);
      this.enforce(project, session, cls);

      const message: Message = compact({
        schemaVersion: SCHEMA_VERSION,
        id,
        projectId,
        platformSessionId: sessionId,
        sender: data.sender,
        recipients: data.recipients,
        kind: data.kind,
        content: data.content,
        timestamp: nowTimestamp(),
        correlationId: data.correlationId,
        taskRefs: data.taskRefs,
        resourceRefs: data.resourceRefs,
        deliveryState: "persisted" as const,
      });
      const rec = await msgs.append((seq) =>
        this.envelope("message.appended", streams.sessionMessages(sessionId), seq, projectId, data.sender, { message }, { correlationId: data.correlationId }),
      );
      idx.set(id, { seq: rec.seq, hash });
      this.files.crash?.("commit:after-log");
      await this.syncSessionProjection(projectId, sessionId, ev, msgs);
      return { message, event: rec.data as EventOf<"message.appended">, duplicate: false };
    }));
  }

  async setDeliveryState(
    projectId: ProjectId,
    sessionId: SessionId,
    messageId: MessageId,
    to: Exclude<DeliveryState, "persisted">,
    actor: ActorRef,
    detail?: string,
  ): Promise<Message> {
    return this.files.mutex.run(`session:${sessionId}`, async () => {
      const { ev, msgs } = await this.requireSessionLogs(projectId, sessionId);
      if (!msgs || !this.indexFor(sessionId, msgs).has(messageId)) throw new StoreError("NOT_FOUND", "message not found", { messageId });
      await msgs.append((seq) =>
        this.envelope("message.delivery_changed", streams.sessionMessages(sessionId), seq, projectId, actor, compact({ messageId, to, detail })),
      );
      await this.syncSessionProjection(projectId, sessionId, ev, msgs);
      return CommanderStore.foldMessages(msgs.all().map((r) => r.data)).find((m) => m.id === messageId)!;
    });
  }

  async listMessages(projectId: ProjectId, sessionId: SessionId): Promise<Message[]> {
    return this.files.mutex.run(`session:${sessionId}`, async () => {
      const { msgs } = await this.requireSessionLogs(projectId, sessionId);
      return CommanderStore.foldMessages(msgs?.all().map((r) => r.data) ?? []);
    });
  }

  /** Ordered replay for SSE reconnects: events with seq > afterSeq. */
  async readStream(projectId: ProjectId, sessionId: SessionId, which: "events" | "messages", afterSeq = 0, limit = 500): Promise<Envelope[]> {
    return this.files.mutex.run(`session:${sessionId}`, async () => {
      const { ev, msgs } = await this.requireSessionLogs(projectId, sessionId);
      const log = which === "events" ? ev : msgs;
      return (log?.read(afterSeq, Math.min(limit, 5000)) ?? []).map((r) => r.data);
    });
  }
}
