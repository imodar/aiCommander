import {
  AppendMessageRequest,
  BrainDocId,
  CreateProjectInput,
  ImportBrainRequest,
  nowTimestamp,
  OpenSessionInput,
  type Observed,
  ProjectId,
  type ProjectId as ProjectIdT,
  SessionId,
  SessionStatusRequest,
} from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../app";
import { canAccessProject } from "../auth/principals";
import { MAX_CURSOR_CHARS } from "../events/feed";
import { serveProjectEvents } from "../events/sse";
import { fromStore, HttpError } from "../http/errors";
import { ACTORS, fitInline, RelayBusyError } from "@aicommander/relay";
import { commandOf } from "../team/commands";
import type { ActorRef, Message } from "@aicommander/contracts";
import type { FastifyReply } from "fastify";

const MAX_SSE_PER_ACTOR = 8;

type Params = { pid?: string; sid?: string; docId?: string };

export function registerApiRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { store, bus } = ctx;
  const sseCount = new Map<string, number>();
  // Open event streams are hijacked, so app.close() would wait for them forever; end them first.
  const shutdown = new AbortController();
  app.addHook("preClose", async () => shutdown.abort());

  /** Validates :pid and the caller's access. Inaccessible projects look exactly like missing ones. */
  const projectParam = (req: FastifyRequest): ProjectIdT => {
    const raw = (req.params as Params).pid;
    const pid = ProjectId.safeParse(raw);
    if (!pid.success) throw new HttpError(400, "invalid_input", "invalid project id");
    if (!req.principal || !canAccessProject(req.principal, pid.data)) throw new HttpError(404, "not_found", "project not found");
    return pid.data;
  };
  const sessionParam = (req: FastifyRequest) => {
    const sid = SessionId.safeParse((req.params as Params).sid);
    if (!sid.success) throw new HttpError(400, "invalid_input", "invalid session id");
    return sid.data;
  };
  const requireProject = async (pid: ProjectIdT) => {
    const p = await store.getProject(pid);
    if (!p) throw new HttpError(404, "not_found", "project not found");
    return p;
  };

  // ---- projects -----------------------------------------------------------

  app.get("/api/projects", async (req) => {
    const p = ctx.requireScope(req, "read");
    const all = await store.listProjects();
    return fromStore(all.filter((x) => canAccessProject(p, x.id)));
  });

  app.post("/api/projects", async (req, reply) => {
    const p = ctx.requireScope(req, "admin");
    const project = await store.createProject(CreateProjectInput.parse(req.body), p.actor);
    bus.notify(project.id);
    return reply.status(201).send(project);
  });

  app.get("/api/projects/:pid", async (req) => {
    ctx.requireScope(req, "read");
    return fromStore(await requireProject(projectParam(req)));
  });

  // ---- sessions -----------------------------------------------------------

  app.get("/api/projects/:pid/sessions", async (req) => {
    ctx.requireScope(req, "read");
    const pid = projectParam(req);
    await requireProject(pid);
    return fromStore(await store.listSessions(pid));
  });

  app.post("/api/projects/:pid/sessions", async (req, reply) => {
    const p = ctx.requireScope(req, "write");
    const pid = projectParam(req);
    const session = await store.openSession(pid, OpenSessionInput.parse(req.body), p.actor);
    bus.notify(pid);
    return reply.status(201).send(session);
  });

  app.get("/api/projects/:pid/sessions/:sid", async (req) => {
    ctx.requireScope(req, "read");
    const pid = projectParam(req);
    const s = await store.getSession(pid, sessionParam(req));
    if (!s) throw new HttpError(404, "not_found", "session not found");
    return fromStore(s);
  });

  /**
   * Owner-only status change. paused: messages, results, checkpoints and audit continue, new
   * dispatch stops; archived: no new conversation or dispatch, late results and audit still accepted.
   * The store enforces both (packages/contracts/src/policy.ts).
   */
  app.post("/api/projects/:pid/sessions/:sid/status", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const pid = projectParam(req);
    const sid = sessionParam(req);
    const body = SessionStatusRequest.parse(req.body);
    const session = await store.setSessionStatus(pid, sid, body.to, p.actor, body.reason);
    bus.notify(pid);
    return session;
  });

  // ---- messages -----------------------------------------------------------

  app.get("/api/projects/:pid/sessions/:sid/messages", async (req) => {
    ctx.requireScope(req, "read");
    const pid = projectParam(req);
    return fromStore(await store.listMessages(pid, sessionParam(req)));
  });

  app.post("/api/projects/:pid/sessions/:sid/messages", async (req, reply) => {
    const p = ctx.requireScope(req, "write");
    const pid = projectParam(req);
    const sid = sessionParam(req);
    const body = AppendMessageRequest.parse(req.body);
    // "system" messages are platform notices; only the owner may author one over HTTP.
    if (body.kind === "system" && p.actor.kind !== "owner") throw new HttpError(403, "forbidden", "system messages are owner-only");
    // Commander's own chat commands: answered here, from what Commander knows, with no model call.
    const command = p.actor.kind === "owner" && body.kind === "chat" && body.content.type === "text" && ctx.commands ? commandOf(body.content.text) : null;
    if (command && ctx.commands) {
      const session = await store.getSession(pid, sid);
      if (session?.status === "open") {
        const res = await store.appendMessage(pid, sid, { ...body, sender: p.actor });
        if (!res.duplicate) {
          const text = await ctx.commands.run(pid, command).catch((e: unknown) => `Commander could not answer /${command}: ${e instanceof Error ? e.message.slice(0, 300) : "unknown error"}`);
          await store.appendMessage(pid, sid, { sender: ACTORS.relay, recipients: [], kind: "system", content: { type: "text", text: fitInline(text) }, ...(res.message.correlationId ? { correlationId: res.message.correlationId } : {}) });
          bus.notify(pid);
        }
        return reply.status(res.duplicate ? 200 : 201).send(res.message);
      }
    }
    const mode = relayModeOf(body.recipients);
    if (ctx.relay && p.actor.kind === "owner" && body.kind === "chat" && body.content.type === "text" && mode) {
      // Emergency pause (Backup & Recovery): no new advisor/orchestrator runs. A run already in progress finishes and records its result.
      if (ctx.writePause.paused) {
        await ctx.security.recordThrottled(`refused:relay:${p.actor.id}`, 60_000, { type: "control.write_refused", outcome: "refused", actor: p.actor, ip: req.ip, detail: "advisor relay request while AI writes are paused" }).catch(() => {});
        throw new HttpError(423, "unavailable", "AI actions are paused (Backup & Recovery). Resume them to send this to the advisor.", true);
      }
      const session = await store.getSession(pid, sid);
      if (session?.status === "open") return dispatchToAdvisor(ctx, req, reply, pid, sid, p.actor, body.content.text, body.id, mode);
    }
    // The sender is always the authenticated identity, never client-supplied.
    const res = await store.appendMessage(pid, sid, { ...body, sender: p.actor });
    if (!res.duplicate) bus.notify(pid);
    return reply.status(res.duplicate ? 200 : 201).send(res.message);
  });

  // ---- live events (SSE) --------------------------------------------------

  app.get("/api/projects/:pid/events", async (req, reply) => {
    const p = ctx.requireScope(req, "read");
    const pid = projectParam(req);
    await requireProject(pid);
    const key = `${p.actor.kind}:${p.actor.id}`;
    const open = sseCount.get(key) ?? 0;
    if (open >= MAX_SSE_PER_ACTOR) throw new HttpError(429, "unavailable", "too many open event streams", true);
    const header = req.headers["last-event-id"];
    const q = (req.query as { cursor?: string }).cursor;
    const rawCursor = typeof header === "string" ? header : q;
    if (rawCursor && rawCursor.length > MAX_CURSOR_CHARS) throw new HttpError(400, "invalid_input", "resume cursor too large");
    const cursor = ctx.feed.cursors.decode(pid, rawCursor);
    const token = req.loginToken;
    sseCount.set(key, open + 1);
    reply.hijack();
    try {
      await serveProjectEvents(reply.raw, ctx.feed, bus, pid, cursor, {
        heartbeatMs: ctx.sseHeartbeatMs,
        drainTimeoutMs: 30_000,
        stillAuthorized: () => (token ? ctx.sessions.peek(token) !== null : true),
        onError: (e) => req.log.error({ err: e }, "event stream failed"),
        shutdown: shutdown.signal,
      });
    } finally {
      const n = (sseCount.get(key) ?? 1) - 1;
      if (n <= 0) sseCount.delete(key);
      else sseCount.set(key, n);
    }
  });

  // ---- project brain (read-only imported instructions) --------------------

  app.get("/api/projects/:pid/brain", async (req) => {
    ctx.requireScope(req, "read");
    const pid = projectParam(req);
    await requireProject(pid);
    const index = await ctx.brain.getIndex(pid);
    if (index) return fromStore(index);
    const none: Observed<null> = {
      data: null,
      source: "filestore",
      observedAt: nowTimestamp(),
      freshness: "unknown",
      confidence: "unknown",
      capability: ctx.config.importRoots.length ? "supported" : "disabled",
      errors: [],
    };
    return none;
  });

  app.post("/api/projects/:pid/brain/import", async (req, reply) => {
    const p = ctx.requireScope(req, "admin");
    const pid = projectParam(req);
    const project = await requireProject(pid);
    const { sourceIndex } = ImportBrainRequest.parse(req.body ?? {});
    let result: Awaited<ReturnType<typeof ctx.brain.import>>;
    try {
      // No import source: the project's own work folder (when it has one) is where its steering files are.
      const index = !project.sourceRefs[sourceIndex] && ctx.brainFromWorkspace ? await ctx.brainFromWorkspace(project, p.actor) : undefined;
      if (index !== undefined) {
        if (!index) throw new HttpError(409, "conflict", "This project has no import source and its work folder could not be read (or has no CLAUDE.md or .claude files). Check Project setup.");
        result = { index, prunedSnapshots: 0 };
      } else result = await ctx.brain.import(project, sourceIndex, p.actor);
    } catch (e) {
      const why = e instanceof HttpError ? e.message : e instanceof Error ? e.message : "unknown error";
      await ctx.security.record({ type: "brain.imported", outcome: "failed", actor: p.actor, ip: req.ip, projectId: pid, detail: `source ${sourceIndex}: ${why}`.slice(0, 500) }).catch(() => {});
      throw e;
    }
    const { index, prunedSnapshots } = result;
    const redactions = index.documents.reduce((n, d) => n + d.redactions, 0);
    await ctx.security.record({
      type: "brain.imported",
      outcome: "succeeded",
      actor: p.actor,
      ip: req.ip,
      projectId: pid,
      detail: `${index.documents.length} document(s), ${index.skipped.length} skipped, ${redactions} redaction(s), ${prunedSnapshots} superseded snapshot file(s) removed${index.source.commit ? `, commit ${index.source.commit.slice(0, 12)}` : ""}`,
    });
    req.log.info({ projectId: pid, documents: index.documents.length, skipped: index.skipped.length, prunedSnapshots }, "brain imported");
    return reply.status(201).send(index);
  });

  app.get("/api/projects/:pid/brain/:docId", async (req) => {
    ctx.requireScope(req, "read");
    const pid = projectParam(req);
    const docId = BrainDocId.safeParse((req.params as Params).docId);
    if (!docId.success) throw new HttpError(400, "invalid_input", "invalid document id");
    const doc = await ctx.brain.getDocument(pid, docId.data);
    if (!doc) throw new HttpError(404, "not_found", "document not found");
    return fromStore(doc);
  });
}

/** Owner chat goes to the advisor when it names the advisor, or names nobody. */
/**
 * Which AI mode the owner chose for this message, from its recipients. Only an explicit choice runs a
 * model: the advisor alone = Advisor mode; the advisor and the orchestrator = Collaboration mode.
 * No recipient (or anyone else) = the message is only stored. Direct mode never comes through here:
 * it is typed straight into the native session's terminal (/api/direct).
 */
export function relayModeOf(recipients: readonly ActorRef[] | undefined): "advisor" | "collaboration" | null {
  if (!recipients || recipients.length === 0) return null;
  const is = (r: ActorRef, a: ActorRef) => r.kind === a.kind && r.id === a.id;
  if (recipients.every((r) => is(r, ACTORS.advisor))) return "advisor";
  const both = recipients.every((r) => is(r, ACTORS.advisor) || is(r, ACTORS.orchestrator));
  return both && recipients.some((r) => is(r, ACTORS.advisor)) && recipients.some((r) => is(r, ACTORS.orchestrator)) ? "collaboration" : null;
}

/**
 * Hands an owner message to the relay. Answers as soon as the owner's message is durably stored;
 * the advisor and orchestrator hops continue in the background and arrive over the event stream.
 */
async function dispatchToAdvisor(ctx: AppContext, req: FastifyRequest, reply: FastifyReply, pid: ProjectIdT, sid: Message["platformSessionId"], owner: ActorRef, text: string, clientId: Message["id"] | undefined, mode: "advisor" | "collaboration") {
  const relay = ctx.relay!;
  const accepted = new Promise<{ message: Message; duplicate: boolean }>((resolve, reject) => {
    relay
      .submit(pid, sid, owner, text, clientId, { mode, onAccepted: (message, duplicate) => resolve({ message, duplicate }) })
      .then((out) => req.log.info({ projectId: pid, sessionId: sid, status: out.status }, "advisor request finished"))
      .catch((e: unknown) => {
        reject(e);
        req.log.error({ err: e, projectId: pid, sessionId: sid }, "advisor request failed");
      });
  });
  try {
    const { message, duplicate } = await accepted;
    return reply.status(duplicate ? 200 : 201).send(message);
  } catch (e) {
    if (e instanceof RelayBusyError) throw new HttpError(409, "conflict", "the advisor is still answering the previous message in this session", true);
    throw e;
  }
}
