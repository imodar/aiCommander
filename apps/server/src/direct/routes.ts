import type { Project, ProjectId } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app";
import { SSE_HEADERS } from "../events/sse";
import { HttpError } from "../http/errors";
import type { ChannelService } from "../channel/service";
import { BOARD_COLUMNS, buildBoard, type IssueInfo, type PullInfo } from "./board";
import { ANSWER_KEY, type DirectService } from "./service";
import type { SwitchEngine } from "./switch";
import { TmuxSource } from "./tmux";
import type { ChannelReconciler } from "../observe/reconcile";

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
const Answer = z
  .strictObject({ source: z.string().min(1).max(40), session: z.string().min(1).max(64), key: z.string().regex(ANSWER_KEY).optional(), text: z.string().min(1).max(4000).optional() })
  .refine((b) => (b.key === undefined) !== (b.text === undefined), "give either a key or a text");
const Connect = z.strictObject({ source: z.string().min(1).max(40), session: z.string().min(1).max(64), name: z.string().min(1).max(40) });

/**
 * The one command that adds the channel to a Claude Code setup. Local scope, run in the session's
 * own folder: two sessions of one OS user (orch and tl) each keep their own token.
 */
export function mcpAddCommand(url: string, token: string, folder?: string): string {
  const add = `claude mcp add --scope local --transport http commander ${url} --header "Authorization: Bearer ${token}"`;
  return folder ? `cd '${folder.replace(/'/g, `'\\''`)}' && ${add}` : add;
}

export type { ChannelState } from "../observe/reconcile";

/**
 * Direct mode routes. Owner only (admin scope): a terminal is the owner typing into a native
 * session, never a service token. State changes go through the usual cookie + CSRF + Origin checks.
 */
export function registerDirect(
  app: FastifyInstance,
  ctx: AppContext,
  direct: DirectService,
  ch: { channel: ChannelService; channelUrls: string[]; reconciler: ChannelReconciler; switches?: SwitchEngine },
): void {
  const boards = new Map<string, { at: number; value: Promise<unknown> }>();
  const ghCache = new Map<string, { at: number; value: Promise<{ pulls: PullInfo[]; issues: IssueInfo[]; repo: string | null; error: string | null }> }>();
  /** The project's pull requests and issues (cached a minute: GitHub's rate limit is shared with the rest of Commander). */
  const githubFor = (p: Project) => {
    const hit = ghCache.get(p.id);
    if (hit && Date.now() - hit.at < 60_000) return hit.value;
    const value = (async () => {
      const gh = await ctx.githubBindings.resolve(p).catch(() => null);
      if (!gh) return { pulls: [], issues: [], repo: null, error: null };
      if (!gh.client) return { pulls: [], issues: [], repo: gh.repo, error: gh.problem ?? "GitHub is not connected" };
      try {
        const [open, closed, issues] = await Promise.all([gh.client.tower.pulls(gh.repo, "open", 1, 50), gh.client.tower.pulls(gh.repo, "closed", 1, 20), gh.client.tower.issues(gh.repo, 30)]);
        const str = (v: unknown) => (typeof v === "string" ? v : null);
        const pull = (x: Record<string, unknown>): PullInfo => ({
          number: Number(x.number),
          title: String(x.title ?? "").slice(0, 300),
          branch: String((x.head as { ref?: unknown } | null)?.ref ?? "").slice(0, 200),
          state: x.merged_at ? "merged" : x.state === "open" ? "open" : "closed",
          draft: x.draft === true,
          url: String(x.html_url ?? ""),
          author: str((x.user as { login?: unknown } | null)?.login),
          at: str(x.merged_at) ?? str(x.updated_at),
        });
        return {
          pulls: [...open, ...closed].map(pull).filter((x) => Number.isInteger(x.number) && /^https:\/\//.test(x.url)),
          issues: issues
            .map((x) => ({ number: Number(x.number), title: String(x.title ?? "").slice(0, 300), url: String(x.html_url ?? ""), labels: Array.isArray(x.labels) ? x.labels.map((l) => String((l as { name?: unknown }).name ?? "")).filter(Boolean) : [], at: str(x.updated_at) }))
            .filter((x) => Number.isInteger(x.number) && /^https:\/\//.test(x.url)),
          repo: gh.repo,
          error: null,
        };
      } catch (e) {
        return { pulls: [], issues: [], repo: gh.repo, error: e instanceof Error ? e.message.slice(0, 200) : "GitHub could not be read" };
      }
    })();
    ghCache.set(p.id, { at: Date.now(), value });
    return value;
  };
  const localUrl = ch.channelUrls[0] ?? null;
  const publicUrl = ch.channelUrls.find((u) => /^https:\/\//.test(u)) ?? null;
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
  const audit = (req: FastifyRequest, type: "direct.attached" | "direct.session_started" | "direct.session_ended" | "direct.hooks_changed", detail: string, projectId?: string | null) =>
    ctx.security
      .record({ type, outcome: "succeeded", actor: req.principal!.actor, ip: req.ip, ...(projectId ? { projectId: projectId as ProjectId } : {}), detail: detail.slice(0, 300) })
      .catch((err: unknown) => req.log.error({ err }, "security log write failed"));

  app.get("/api/direct/projects/:pid", async (req) => {
    owner(req);
    return direct.view(await project(req));
  });

  /**
   * The project screen: every session with its state and last lines, the agent channel, the work
   * folder's branches. Read-only: connecting sessions to the agent channel and moving their memory
   * into Commander happen in the observer loop or on POST .../channel/reconcile; this only shows
   * where that stands.
   */
  app.get("/api/direct/projects/:pid/live", async (req) => {
    owner(req);
    const pid = await project(req);
    const [live, log, branches, lane] = await Promise.all([direct.live(pid), ch.channel.recent(pid, 40).catch(() => []), direct.branches(pid).catch(() => null), direct.glmLane(pid)]);
    const sessions = ch.reconciler.assess(pid, live.sessions).map(({ session, channel }) => ({ ...session, channel }));
    return { paused: live.paused, fix: live.fix, helperUpdate: live.helperUpdate ?? null, sources: live.sources.map(({ sessions: _s, ...rest }) => rest), sessions, channel: log, branches, lane };
  });

  /**
   * The live agent tree: each Claude Code session of the project and its subagents, with the task each works on
   * and its last tool, read passively from Claude Code's transcript files (no hooks, nothing typed).
   */
  app.get("/api/direct/projects/:pid/tree", async (req) => {
    owner(req);
    return direct.activity(await project(req));
  });

  /**
   * The owner connects every Claude Code session of the project that can be connected (and moves its
   * auto-memory into Commander) now, and waits for the result. Retries a recent failure at once.
   */
  app.post("/api/direct/projects/:pid/channel/reconcile", async (req) => {
    const p = owner(req);
    const pid = await project(req);
    if (direct.paused()) throw new HttpError(423, "unavailable", "AI actions are paused (Backup & Recovery).", true);
    const live = await direct.live(pid);
    const results = await ch.reconciler.reconcile(pid, live.sessions, { actor: p.actor, ip: req.ip }, "owner");
    return { results };
  });

  /** Every session, in every project, that waits on the owner now (a question or a permission prompt on its screen). */
  app.get("/api/direct/waiting", async (req) => {
    owner(req);
    const items = direct.waiting();
    const names = new Map<string, string>();
    for (const pid of new Set(items.map((w) => w.projectId))) names.set(pid, (await ctx.store.getProject(pid as ProjectId).catch(() => null))?.name ?? pid);
    return { items: items.map((w) => ({ ...w, projectName: names.get(w.projectId) ?? w.projectId })), at: new Date().toISOString() };
  });

  /** The owner's answer to a waiting session: one key (an option number, arrows, Tab, Escape, Enter) or a line of text. */
  app.post("/api/direct/projects/:pid/answer", async (req, reply) => {
    owner(req);
    const pid = await project(req);
    const b = Answer.parse(req.body);
    if (direct.paused()) throw new HttpError(423, "unavailable", "AI actions are paused (Backup & Recovery).", true);
    await direct.answer(pid, b.source, b.session, { ...(b.key !== undefined ? { key: b.key } : {}), ...(b.text !== undefined ? { text: b.text } : {}) });
    return reply.status(204).send();
  });

  /**
   * The project board (read-only kanban): Claude Code's own plan steps, worktrees and branches, pull requests and
   * issues, open problems and sessions waiting on the owner. Built from what each source shows; dispatches nothing.
   */
  app.get("/api/direct/projects/:pid/board", async (req) => {
    owner(req);
    const pid = await project(req);
    const hit = boards.get(pid);
    if (hit && Date.now() - hit.at < 8000) return hit.value;
    const value = (async () => {
      const p = await ctx.store.getProject(pid);
      const [tree, git, gh, inc] = await Promise.all([
        direct.activity(pid).catch(() => null),
        direct.gitBoard(pid).catch(() => null),
        p ? githubFor(p) : Promise.resolve({ pulls: [], issues: [], repo: null, error: null }),
        Promise.resolve(ctx.incidents?.(pid)).catch(() => null),
      ]);
      const sessions = (tree?.sources ?? []).flatMap((s) => s.sessions.map((x) => ({ name: x.label ?? x.tmuxSession ?? x.node.name, node: x.node })));
      const open = ((inc as { open?: Array<{ id: string; title: string; impact: string; responsibleActor: string; firstSeen: string; rule: string }> } | null)?.open ?? []).filter((x) => x.rule !== "blocked-prompt");
      const cards = buildBoard({
        now: Date.now(),
        base: git?.base ?? null,
        sessions,
        worktrees: git?.worktrees ?? [],
        branches: git?.branches ?? [],
        pulls: gh.pulls,
        issues: gh.issues,
        problems: open.map((x) => ({ id: x.id, title: x.title, impact: x.impact, responsible: x.responsibleActor, at: x.firstSeen })),
        waiting: direct.waiting().filter((w) => w.projectId === pid),
      });
      return {
        at: new Date().toISOString(),
        columns: BOARD_COLUMNS,
        cards,
        sources: { plan: tree !== null, git: git !== null, github: gh.repo, githubError: gh.error, incidents: inc !== null },
      };
    })();
    boards.set(pid, { at: Date.now(), value });
    value.catch(() => boards.delete(pid));
    return value;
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
  /**
   * The owner turns Commander's lifecycle hooks on or off for a remembered session (applies at its next start
   * from Commander): mid-turn message notices after tool calls, and no tool runs while the owner's STOP is set.
   */
  app.post("/api/direct/projects/:pid/native/hooks", async (req) => {
    owner(req);
    const pid = await project(req);
    const body = NativeTarget.extend({ on: z.boolean() }).parse(req.body ?? {});
    const r = await direct.setNativeHooks(pid, body.source, body.session, body.on);
    await audit(req, "direct.hooks_changed", `${body.source}/${body.session}: Commander's hooks ${body.on ? "on" : "off"} (applies at its next start)`, pid);
    return r;
  });

  app.post("/api/direct/projects/:pid/native/start", async (req) => {
    owner(req);
    const pid = await project(req);
    const body = NativeTarget.parse(req.body ?? {});
    const r = await direct.startNative(pid, body.source, body.session);
    const how = r.resumes === "own" ? "continuing its own conversation" : r.resumes === "latest" ? "continuing the folder's latest conversation" : "with a new conversation";
    await audit(req, "direct.session_started", `${body.source}/${body.session} ${r.restarted ? "restarted" : "started"} ${how}; launch flags: ${r.launch.join(" ") || (r.launchKnown ? "none" : "not known")}${r.hooks ? "; with Commander's hooks" : ""}`, pid);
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

  /** Every Claude Code process where a source's sessions run, with its account folder (read-only). */
  app.get("/api/direct/projects/:pid/native/processes", async (req) => {
    owner(req);
    const pid = await project(req);
    const q = req.query as { source?: unknown };
    if (typeof q.source !== "string") throw new HttpError(400, "invalid_input", "source is required");
    return { processes: await direct.accountProcesses(pid, q.source) };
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
   * Moves orch, tl, ... to another signed-in account, continuing the same conversation, as one
   * recoverable operation (direct/switch.ts). Answers once the operation is recorded; its progress is
   * at GET /api/direct/switch/:id. An advisor's request arrives as an approval the owner decided:
   * pass its approvalId and the approval is consumed for exactly this switch.
   */
  app.post("/api/direct/projects/:pid/native/switch", async (req, reply) => {
    const p = owner(req);
    const pid = await project(req);
    const body = z.strictObject({ source: z.string().min(1).max(40), session: z.string().min(1).max(64), account: z.string().min(1).max(60), mode: z.enum(["idle", "interrupt"]).default("idle"), approvalId: z.string().max(40).optional() }).parse(req.body ?? {});
    if (!ch.switches || !ctx.comms) throw new HttpError(503, "unavailable", "account switching is not available on this server", true);
    // An older docker helper refuses the new start line, and only after the old runtime has stopped: refuse first.
    const helper = direct.sourceInfo(body.source)?.kind === "docker" ? direct.helperUpdate() : null;
    if (helper) throw new HttpError(409, "conflict", `the docker helper on this server is older than this Commander version, so the switch would stop ${body.session} and then fail to start it. Run this once on the server as root, then switch again: ${helper}`);
    await ctx.comms.refreshAgents(pid);
    const member = ch.channel.byTarget(pid, body.source, body.session);
    let agent = member ? await ctx.comms.identityOf(member) : ctx.comms.agents.byTarget(pid, body.source, body.session);
    if (!member) {
      // Not on the channel: nothing else refreshes its identity, so its recorded account is brought up to
      // what the session screen shows (the remembered session's account folder) before the switch starts.
      const rec = direct.nativeRecord(pid, body.source, body.session);
      if (!rec && !agent) throw new HttpError(404, "not_found", "Commander has not seen a Claude Code session by that name in this project");
      if (rec) agent = await ctx.comms.agents.observe({ projectId: pid, name: agent?.name ?? body.session, origin: "native", source: body.source, session: body.session, host: { kind: direct.sourceInfo(body.source)?.kind ?? "unknown", workdir: rec.path }, nativeSessionId: rec.resumeId, ...(rec.config ? { account: rec.config } : {}) });
    }
    if (!agent) throw new HttpError(404, "not_found", "Commander has not seen a Claude Code session by that name in this project");
    if (body.approvalId) {
      const a = await ctx.approvals.get(pid, body.approvalId as never);
      if (a.action !== "direct.account_switch" || a.args.agentId !== agent.agentId || a.args.toAccount !== body.account) throw new HttpError(409, "conflict", "that approval is for a different switch");
      await ctx.approvals.consume(pid, a.id, { action: a.action, target: a.target, argsHash: a.argsHash }, p.actor);
    }
    const op = await ch.switches.request({ agent, to: body.account, mode: body.mode, by: { kind: "owner", id: p.actor.id, name: p.actor.displayName ?? "owner" }, ...(body.approvalId ? { approvalId: body.approvalId } : {}) });
    await audit(req, "direct.session_started", `${body.source}/${body.session}: account switch ${op.id} ${op.from} -> ${op.to} requested`, pid);
    return reply.status(202).send({ operation: op });
  });

  app.get("/api/direct/switch/:id", async (req) => {
    owner(req);
    const op = ch.switches?.get((req.params as { id: string }).id);
    if (!op) throw new HttpError(404, "not_found", "no such switch");
    return { operation: op };
  });

  app.get("/api/direct/projects/:pid/switches", async (req) => {
    owner(req);
    const pid = await project(req);
    return { operations: ch.switches?.list(pid) ?? [] };
  });

  /** The owner's recovery choice for a failed or interrupted switch: retry, rollback or abandon. */
  app.post("/api/direct/switch/:id/recover", async (req) => {
    const p = owner(req);
    if (!ch.switches) throw new HttpError(503, "unavailable", "account switching is not available on this server", true);
    const body = z.strictObject({ action: z.enum(["retry", "rollback", "abandon", "accept"]) }).parse(req.body ?? {});
    const op = await ch.switches.recover((req.params as { id: string }).id, body.action, p.actor.displayName ?? p.actor.id);
    await audit(req, "direct.session_started", `account switch ${op.id}: ${body.action}`, op.projectId);
    return { operation: op };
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
