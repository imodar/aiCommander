import type { ProjectId } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app";
import { SSE_HEADERS } from "../events/sse";
import { HttpError } from "../http/errors";
import type { ChannelService } from "../channel/service";
import type { DirectService } from "./service";
import { TmuxSource } from "./tmux";

const Attach = z.strictObject({
  source: z.string().min(1).max(40),
  session: z.string().min(1).max(64),
  cols: z.number().int().min(10).max(1000),
  rows: z.number().int().min(2).max(500),
  readOnly: z.boolean().default(false),
  projectId: z.string().max(80).nullable().default(null),
});
const Input = z.strictObject({
  data: z.string().min(1).max(64 * 1024),
  /** Set when `data` is a message typed in the composer: it is kept verbatim in the direct log. */
  message: z.string().max(64 * 1024).optional(),
});
const Resize = z.strictObject({ cols: z.number().int().min(10).max(1000), rows: z.number().int().min(2).max(500) });
const NativeTarget = z.strictObject({ source: z.string().min(1).max(40), session: z.string().min(1).max(64) });
const Start = z.strictObject({ accountId: z.string().max(80).nullable().default(null), title: z.string().max(120).optional() });
const Sources = z.strictObject({ sources: z.array(TmuxSource).max(20) });
const Connect = z.strictObject({ source: z.string().min(1).max(40), session: z.string().min(1).max(64), name: z.string().min(1).max(40) });

/**
 * The one command that adds the channel to a Claude Code setup. Local scope, run in the session's
 * own folder: two sessions of one OS user (orch and tl) each keep their own token.
 */
export function mcpAddCommand(url: string, token: string, folder?: string): string {
  const add = `claude mcp add --scope local --transport http commander ${url} --header "Authorization: Bearer ${token}"`;
  return folder ? `cd '${folder.replace(/'/g, `'\\''`)}' && ${add}` : add;
}

/** How a session on the project screen is connected to the agent channel. */
export type ChannelState =
  /** memory: where the session's memory lives ("commander" once its own auto-memory is off in its folder). */
  | { state: "connected"; name: string; restartNeeded: boolean; memory: "commander" | "pending" | "failed"; memoryReason?: string }
  | { state: "connecting" }
  | { state: "at-next-start" }
  /** button: one Connect button can fix it (it shows the command); false: it cannot be connected from here. */
  | { state: "manual"; reason: string; button: boolean };

/**
 * Direct mode routes. Owner only (admin scope): a terminal is the owner typing into a native
 * session, never a service token. State changes go through the usual cookie + CSRF + Origin checks.
 */
export function registerDirect(
  app: FastifyInstance,
  ctx: AppContext,
  direct: DirectService,
  ch: { channel: ChannelService; channelUrls: string[]; autoConnect?: boolean },
): void {
  const localUrl = ch.channelUrls[0] ?? null;
  const publicUrl = ch.channelUrls.find((u) => /^https:\/\//.test(u)) ?? null;
  /** Sessions Commander is connecting now, or could not connect (and why), by project/source/session. */
  const connecting = new Map<string, { at: number; reason?: string }>();
  const RETRY_MS = 10 * 60_000;
  const owner = (req: FastifyRequest) => {
    const p = ctx.requireScope(req, "admin");
    if (p.actor.kind !== "owner") throw new HttpError(403, "forbidden", "terminals are for the owner only");
    return p;
  };
  const project = async (req: FastifyRequest): Promise<ProjectId> => {
    const pid = (req.params as { pid: string }).pid as ProjectId;
    if (!(await ctx.store.getProject(pid))) throw new HttpError(404, "not_found", "no such project");
    return pid;
  };
  const audit = (req: FastifyRequest, type: "direct.attached" | "direct.session_started" | "direct.session_ended", detail: string, projectId?: string | null) =>
    ctx.security
      .record({ type, outcome: "succeeded", actor: req.principal!.actor, ip: req.ip, ...(projectId ? { projectId: projectId as ProjectId } : {}), detail: detail.slice(0, 300) })
      .catch((err: unknown) => req.log.error({ err }, "security log write failed"));

  app.get("/api/direct/projects/:pid", async (req) => {
    owner(req);
    return direct.view(await project(req));
  });

  /**
   * The project screen: every session with its state and last lines, the agent channel, the work
   * folder's branches. Claude Code sessions found in the project's sources are connected to the
   * agent channel in the background (no typing in the session; its tools load at its next start).
   */
  app.get("/api/direct/projects/:pid/live", async (req) => {
    const p = owner(req);
    const pid = await project(req);
    const [live, log, branches, lane] = await Promise.all([direct.live(pid), ch.channel.recent(pid, 40).catch(() => []), direct.branches(pid).catch(() => null), direct.glmLane(pid)]);
    const members = ch.channel.list(pid);
    const sessions = live.sessions.map((s) => {
      const key = `${pid}|${s.source}|${s.name}`;
      const m = members.find((x) => x.source === s.source && x.session === s.name);
      let channel: ChannelState;
      if (m) {
        // Its folder stops using Claude Code's own auto-memory once: the project memory is in Commander.
        let memory: "commander" | "pending" | "failed" = m.memoryOffAt || s.sourceKind === "commander" ? "commander" : "pending";
        let memoryReason: string | undefined;
        const mk = `${key}|memory`;
        const mc = connecting.get(mk);
        if (memory === "pending" && mc?.reason) {
          memory = "failed";
          memoryReason = mc.reason;
        }
        if (memory !== "commander" && s.running && s.claude && s.path && !direct.paused() && !(mc && (!mc.reason || Date.now() - mc.at < RETRY_MS))) {
          connecting.set(mk, { at: Date.now() });
          void (async () => {
            // First keep what it remembered so far in Commander, then turn its own auto-memory off.
            const got = await direct.readAutoMemory(s.source, s.name, s.path);
            if (!got.ok) return { ok: false as const, reason: got.reason };
            if (got.text?.trim()) {
              const doc = await ctx.steering.importAgentMemory(pid, m.name, got.text, "Commander (automatic)");
              await ctx.security
                .record({ type: "steering.changed", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: pid, detail: `${m.name}: its Claude Code memory (${got.text.length} chars) copied into steering document ${doc}` })
                .catch(() => {});
            }
            return direct.disableAutoMemory(s.source, s.name, s.path);
          })()
            .then(async (done) => {
              if (!done.ok) return void connecting.set(mk, { at: Date.now(), reason: done.reason });
              await ch.channel.markMemoryOff(m.id);
              connecting.delete(mk);
              await ctx.security
                .record({ type: "direct.channel_connected", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: pid, detail: `${m.name}: Claude Code auto-memory off in ${s.path}/.claude/settings.local.json (memory lives in Commander)`.slice(0, 500) })
                .catch(() => {});
            })
            .catch((e: unknown) => connecting.set(mk, { at: Date.now(), reason: e instanceof Error ? e.message : String(e) }));
        }
        const changedAt = [m.createdAt, m.memoryOffAt ?? ""].sort().at(-1)!;
        // Started again from Commander (respawn keeps the tmux session's own creation time).
        const startedAt = [s.createdAt ?? "", s.native?.startedAt ?? ""].sort().at(-1)!;
        channel = { state: "connected", name: m.name, restartNeeded: s.running && s.sourceKind !== "commander" && !!startedAt && changedAt > startedAt, memory, ...(memoryReason ? { memoryReason } : {}) };
      }
      else if (s.sourceKind === "commander") channel = { state: "at-next-start" };
      else if (!s.running) channel = { state: "manual", reason: "It is not running. Start it and it connects by itself.", button: false };
      else if (s.name.startsWith("signin-")) channel = { state: "manual", reason: "Signs a Claude account in. When it shows Claude Code's prompt, the account is ready: type /exit.", button: false };
      else if (!s.claude) channel = { state: "manual", reason: "Not a Claude Code session.", button: false };
      else {
        const c = connecting.get(key);
        // Local scope is per folder: of sessions sharing one folder, only one can hold the token there.
        const group = live.sessions.filter((o) => o.source === s.source && o.path === s.path && o.claude);
        const holder = group.find((o) => members.some((m) => m.source === o.source && m.session === o.name)) ?? group.find((o) => o.name === "orch") ?? [...group].sort((a, b) => a.name.localeCompare(b.name))[0];
        const shared = holder && holder !== s ? holder : undefined;
        const url = s.sourceKind === "docker" ? publicUrl : localUrl;
        if (c && !c.reason) channel = { state: "connecting" };
        else if (c?.reason && Date.now() - c.at < RETRY_MS) channel = { state: "manual", reason: c.reason, button: true };
        else if (ch.autoConnect === false) channel = { state: "manual", reason: "Automatic connection is off on this server.", button: true };
        else if (ch.channel.heldElsewhere(pid, s.source, s.name)) channel = { state: "manual", reason: "It is connected to another project's agent channel. Connect moves it to this project.", button: true };
        else if (shared) channel = { state: "manual", reason: `It runs in the same folder as ${shared.name}, which holds the channel there. Start it in its own folder (a worktree) and it connects by itself.`, button: false };
        else if (!url) channel = { state: "manual", reason: "This server has no public https address for the container to reach (AICOMMANDER_ALLOWED_ORIGINS).", button: true };
        else if (direct.paused()) channel = { state: "manual", reason: "AI actions are paused.", button: false };
        else {
          channel = { state: "connecting" };
          connecting.set(key, { at: Date.now() });
          void (async () => {
            const taken = new Set(ch.channel.list(pid).map((x) => x.name));
            const name = !taken.has(s.name) ? s.name : `${s.name}-${s.source}`.slice(0, 40);
            const r = await ch.channel.connect({ projectId: pid, name, source: s.source, session: s.name });
            const done = await direct.installChannel(s.source, s.name, s.path, url, r.token, direct.nativeConfig(pid, s.source, s.name));
            if (!done.ok) {
              await ch.channel.disconnect(r.member.id).catch(() => {});
              connecting.set(key, { at: Date.now(), reason: `Could not connect it by itself: ${done.reason}` });
              return;
            }
            connecting.delete(key);
            await ctx.security
              .record({ type: "direct.channel_connected", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: pid, detail: `${name} = ${s.source}/${s.name} (automatic)` })
              .catch(() => {});
          })().catch((e: unknown) => connecting.set(key, { at: Date.now(), reason: e instanceof Error ? e.message : String(e) }));
        }
      }
      return { ...s, channel };
    });
    return { paused: live.paused, fix: live.fix, sources: live.sources.map(({ sessions: _s, ...rest }) => rest), sessions, channel: log, branches, lane };
  });

  /** A session's conversation, read from its own screen (the owner's messages and the agent's replies). */
  app.get("/api/direct/projects/:pid/chat", async (req) => {
    owner(req);
    const pid = await project(req);
    const q = req.query as { source?: unknown; session?: unknown };
    if (typeof q.source !== "string" || typeof q.session !== "string") throw new HttpError(400, "invalid_input", "source and session are required");
    const chat = await direct.chat(pid, q.source, q.session);
    if (!chat) throw new HttpError(404, "not_found", "no such session in this project");
    return chat;
  });

  /** A read-only view of the GLM coder lane: its service log, or one round (?round=<id>). */
  app.get("/api/direct/projects/:pid/glm", async (req) => {
    owner(req);
    const pid = await project(req);
    const round = (req.query as { round?: unknown }).round;
    const screen = await direct.glmScreen(pid, typeof round === "string" && round ? round : "serve");
    if (!screen) throw new HttpError(404, "not_found", "no such GLM lane round in this project");
    return screen;
  });

  app.post("/api/direct/projects/:pid/sessions", async (req, reply) => {
    owner(req);
    const pid = await project(req);
    const body = Start.parse(req.body ?? {});
    const rec = await direct.start(pid, body);
    await audit(req, "direct.session_started", `${rec.title} (${rec.name}) in ${rec.workdir}`, pid);
    return reply.status(201).send(rec);
  });

  /**
   * Starts a Claude Code session Commander remembers but did not start (orch, tl, ...) again, or
   * restarts it when it runs: same name, same folder, continuing its own conversation.
   */
  app.post("/api/direct/projects/:pid/native/start", async (req) => {
    owner(req);
    const pid = await project(req);
    const body = NativeTarget.parse(req.body ?? {});
    const r = await direct.startNative(pid, body.source, body.session);
    const how = r.resumes === "own" ? "continuing its own conversation" : r.resumes === "latest" ? "continuing the folder's latest conversation" : "with a new conversation";
    await audit(req, "direct.session_started", `${body.source}/${body.session} ${r.restarted ? "restarted" : "started"} ${how}`, pid);
    return r;
  });

  /** The Claude accounts signed in where a source's sessions run (config folders in that user's $HOME). */
  app.get("/api/direct/projects/:pid/native/accounts", async (req) => {
    owner(req);
    const pid = await project(req);
    const q = req.query as { source?: unknown; fresh?: unknown };
    if (typeof q.source !== "string") throw new HttpError(400, "invalid_input", "source is required");
    return { accounts: await direct.accounts(pid, q.source, q.fresh === "1") };
  });

  /** Opens a session there in which the owner signs another Claude account in, once. */
  app.post("/api/direct/projects/:pid/native/signin", async (req, reply) => {
    owner(req);
    const pid = await project(req);
    const body = z.strictObject({ source: z.string().min(1).max(40), account: z.string().min(1).max(20) }).parse(req.body ?? {});
    const r = await direct.signin(pid, body.source, body.account);
    await audit(req, "direct.session_started", `${body.source}/${r.session}: sign-in for account folder ${r.config}`, pid);
    return reply.status(201).send(r);
  });

  /**
   * Moves orch, tl, ... to another signed-in account, continuing the same conversation. Its agent
   * channel moves with it (a new token, added to that account's settings before it restarts).
   */
  app.post("/api/direct/projects/:pid/native/switch", async (req) => {
    owner(req);
    const pid = await project(req);
    const body = z.strictObject({ source: z.string().min(1).max(40), session: z.string().min(1).max(64), account: z.string().min(1).max(60) }).parse(req.body ?? {});
    let channel: string | null = null;
    const r = await direct.switchAccount(pid, body.source, body.session, body.account, async (rec) => {
      const m = ch.channel.list(pid).find((x) => x.source === body.source && x.session === body.session);
      const info = direct.sourceInfo(body.source);
      const url = info?.kind === "docker" ? publicUrl : localUrl;
      if (!m || !url) return;
      const c = await ch.channel.connect({ projectId: pid, name: m.name, source: body.source, session: body.session });
      const done = await direct.installChannel(body.source, body.session, rec.path, url, c.token, rec.config ?? ".claude");
      channel = done.ok ? null : done.reason;
    });
    await audit(req, "direct.session_started", `${body.source}/${body.session} moved from account folder ${r.from} to ${r.to}, same conversation`, pid);
    return { ...r, ...(channel ? { channelProblem: channel } : {}) };
  });

  /** Stops listing a remembered session that is not running. */
  app.post("/api/direct/projects/:pid/native/forget", async (req, reply) => {
    owner(req);
    const pid = await project(req);
    const body = NativeTarget.parse(req.body ?? {});
    await direct.forgetNative(pid, body.source, body.session);
    return reply.status(204).send();
  });

  app.delete("/api/direct/sessions/:id", async (req, reply) => {
    owner(req);
    const id = (req.params as { id: string }).id;
    await direct.end(id);
    await audit(req, "direct.session_ended", id);
    return reply.status(204).send();
  });

  app.get("/api/direct/sources", async (req) => {
    owner(req);
    return { sources: direct.listSources() };
  });

  app.put("/api/direct/sources", async (req) => {
    owner(req);
    const body = Sources.parse(req.body);
    await direct.setSources(body.sources);
    return { sources: direct.listSources() };
  });

  app.post("/api/direct/attach", async (req, reply) => {
    owner(req);
    const body = Attach.parse(req.body);
    const r = await direct.attach(body);
    await audit(req, "direct.attached", `${r.target} (${r.readOnly ? "watch only" : "typing"})`, body.projectId);
    return reply.status(201).send(r);
  });

  app.get("/api/direct/attach/:id/stream", async (req, reply) => {
    owner(req);
    const b = direct.bridge((req.params as { id: string }).id);
    const token = req.loginToken;
    reply.hijack();
    try {
      b.stream(reply.raw, SSE_HEADERS, ctx.sseHeartbeatMs, () => !!token && !!ctx.sessions.peek(token));
    } catch (e) {
      reply.raw.writeHead(409, { "content-type": "application/json" });
      reply.raw.end(JSON.stringify({ error: { code: "conflict", message: e instanceof Error ? e.message : "conflict", retryable: false } }));
    }
  });

  app.post("/api/direct/attach/:id/input", async (req, reply) => {
    owner(req);
    const b = direct.bridge((req.params as { id: string }).id);
    const body = Input.parse(req.body);
    direct.checkInput();
    b.input(body.data);
    if (body.message !== undefined) await direct.record(b, body.message).catch((err: unknown) => req.log.error({ err }, "direct log write failed"));
    return reply.status(204).send();
  });

  app.post("/api/direct/attach/:id/resize", async (req, reply) => {
    owner(req);
    const body = Resize.parse(req.body);
    direct.bridge((req.params as { id: string }).id).resize(body.cols, body.rows);
    return reply.status(204).send();
  });

  app.delete("/api/direct/attach/:id", async (req, reply) => {
    owner(req);
    direct.bridge((req.params as { id: string }).id).close();
    return reply.status(204).send();
  });

  // ---- agent channel (native sessions talk to Commander and to each other over MCP) ----

  app.get("/api/direct/projects/:pid/channel", async (req) => {
    owner(req);
    const pid = await project(req);
    return { members: ch.channel.list(pid), urls: ch.channelUrls };
  });

  /** Connects an existing session (for example orch in a container). The token is shown once. */
  app.post("/api/direct/projects/:pid/channel", async (req, reply) => {
    const p = owner(req);
    const pid = await project(req);
    const body = Connect.parse(req.body);
    if (!direct.hasSource(body.source, pid)) {
      throw new HttpError(400, "invalid_input", "connect a session from one of this project's session sources (Commander's own sessions are connected when they start)");
    }
    const r = await ch.channel.connect({ projectId: pid, ...body });
    await ctx.security
      .record({ type: "direct.channel_connected", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: pid, detail: `${body.name} = ${body.source}/${body.session}` })
      .catch((err: unknown) => req.log.error({ err }, "security log write failed"));
    const folder = (await direct.live(pid).catch(() => null))?.sessions.find((x) => x.source === body.source && x.name === body.session)?.path;
    const urls = direct.sourceInfo(body.source)?.kind === "docker" && publicUrl ? [publicUrl, ...ch.channelUrls.filter((u) => u !== publicUrl)] : ch.channelUrls;
    return reply.status(201).send({ member: r.member, token: r.token, commands: urls.map((u) => ({ url: u, command: mcpAddCommand(u, r.token, folder) })) });
  });

  app.delete("/api/direct/channel/:id", async (req, reply) => {
    const p = owner(req);
    const m = await ch.channel.disconnect((req.params as { id: string }).id);
    await ctx.security
      .record({ type: "direct.channel_disconnected", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: m.projectId as ProjectId, detail: `${m.name} = ${m.source}/${m.session}` })
      .catch((err: unknown) => req.log.error({ err }, "security log write failed"));
    return reply.status(204).send();
  });

  app.addHook("preClose", async () => direct.closeAll());
}
