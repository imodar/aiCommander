import { createHash, randomBytes } from "node:crypto";
import { type ActorRef, type Message, MessageId, type ProjectId, type SessionId, nowTimestamp } from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { z } from "zod";
import { HttpError } from "../http/errors";
import { HOOK_TOKEN, hookTokenFromHash, NAME } from "../direct/tmux";
import type { Dispatcher, MessageView } from "../comms/dispatcher";
import type { AgentIdentity } from "../comms/identity";
import type { ActionState, MessageState } from "../comms/journal";

/*
 * Agent channel: the way native Claude Code sessions (Direct mode) reach Commander and each other.
 *
 * Each connected session is a *member* of one project, with its own bearer token. Claude Code
 * talks to Commander over MCP (its official way to add tools) with that token; Commander knows
 * which session is calling from the token alone, so a session can never speak as another one.
 * Members can only reach members of the same project, and only sessions the owner connected
 * (Commander-started sessions are connected automatically). No model is called by the channel.
 */

const FILE = ["settings", "agent-channel.json"];
export const LOG_TITLE = "Agent channel";

export const ChannelMember = z.strictObject({
  id: z.string().regex(/^am_[0-9a-f]{16}$/),
  projectId: z.string().max(80),
  /** The name other agents use to reach this one (for example "orch"). Unique per project. */
  name: z.string().regex(NAME).max(40),
  /** Where the session lives: a Direct source id ("commander" for Commander's own) and tmux session name. */
  source: z.string().min(1).max(40),
  session: z.string().regex(NAME),
  /** SHA-256 of the bearer token. The token itself is never stored. */
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.string(),
  /** When Claude Code's own auto-memory was turned off in this session's folder (memory lives in Commander). */
  memoryOffAt: z.string().optional(),
  /**
   * A token prepared for the session's next runtime (an account switch installs it in the target account
   * before the source stops). It becomes the token when the old runtime is confirmed stopped.
   */
  pendingTokenHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /** Last authenticated call of the session's runtime (kept at most once a minute; survives restarts). */
  lastCallAt: z.string().optional(),
  /** Hashes of this session's last replaced tokens: a call with one is a runtime using a stale channel setting. */
  retiredTokenHashes: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(3).optional(),
});
export type ChannelMember = z.infer<typeof ChannelMember>;
const MembersFile = z.strictObject({ schemaVersion: z.literal(1), members: z.array(ChannelMember).max(500) });

export type MemberView = Omit<ChannelMember, "tokenHash" | "pendingTokenHash" | "retiredTokenHashes"> & { viaPending?: boolean };
const view = ({ tokenHash: _t, pendingTokenHash: _p, retiredTokenHashes: _r, ...m }: ChannelMember): MemberView => m;

/** Drops C0/C1 control characters (ESC, CR, ...) and DEL; keeps tab and line feed. */
export const plainText = (t: string): string => t.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const TOKEN = /^acht_[A-Za-z0-9_-]{43}$/;

/** The shared message dispatcher and the member's logical agent identity (comms/). */
export interface ChannelComms {
  dispatcher: Dispatcher;
  /** The logical agent behind a channel member (created on first use, mapped from its source/session). */
  identity(me: MemberView): Promise<AgentIdentity>;
}

export interface ChannelDeps {
  store: CommanderStore;
  /** Messages between agents go through the shared dispatcher (persisted first, acknowledged by the receiver). */
  comms?: ChannelComms;
  /** Emergency pause: nothing is delivered or written while it is on. */
  paused: () => boolean;
  /** Tells live views a project changed. */
  notify: (projectId: ProjectId) => void;
  /** Everything else that counts as an agent in this project (team, project agent files, unconnected sessions). */
  roster?: (projectId: ProjectId) => Promise<RosterEntry[]>;
  /** Per-member send limit (messages per minute). */
  perMinute?: number;
  now?: () => number;
}

/** An agent a session can see but not message through the channel, and how it is reached instead. */
export interface RosterEntry {
  name: string;
  kind: "team" | "project-agent" | "session";
  /** What it is, in one line. */
  what: string;
  state: string;
  /** How it is reached (or why it cannot be from here). */
  howToReach: string;
}

export class ChannelService {
  private members: ChannelMember[] = [];
  private readonly sent = new Map<string, number[]>();
  private readonly calls = new Map<string, { at: number; pending: boolean }>();
  private readonly staleCalls = new Map<string, number>();

  private constructor(private readonly deps: ChannelDeps) {}

  static async load(deps: ChannelDeps): Promise<ChannelService> {
    const s = new ChannelService(deps);
    s.members = (await deps.store.files.readJson(FILE, MembersFile))?.members ?? [];
    return s;
  }

  list(projectId: string): MemberView[] {
    return this.members.filter((m) => m.projectId === projectId).map(view);
  }

  /** The other project whose channel this session already holds a token for, if any. */
  heldElsewhere(projectId: string, source: string, session: string): string | null {
    return this.members.find((x) => x.projectId !== projectId && x.source === source && x.session === session)?.projectId ?? null;
  }

  byTarget(projectId: string, source: string, session: string): MemberView | null {
    const m = this.members.find((x) => x.projectId === projectId && x.source === source && x.session === session);
    return m ? view(m) : null;
  }

  /** Connects a session to its project's channel. Returns the token once; only its hash is kept. */
  async connect(input: { projectId: string; name: string; source: string; session: string }): Promise<{ member: MemberView; token: string }> {
    if (!NAME.test(input.name) || input.name.length > 40) throw new HttpError(400, "invalid_input", "agent name: letters, digits, . _ - (up to 40)");
    if (!NAME.test(input.session)) throw new HttpError(400, "invalid_input", "invalid session name");
    const token = `acht_${randomBytes(32).toString("base64url")}`;
    const member: ChannelMember = {
      id: `am_${randomBytes(8).toString("hex")}`,
      projectId: input.projectId,
      name: input.name,
      source: input.source,
      session: input.session,
      tokenHash: hash(token),
      createdAt: nowTimestamp(),
    };
    await this.mutate((cur) => {
      const others = cur.filter((m) => !(m.projectId === input.projectId && m.source === input.source && m.session === input.session));
      if (others.some((m) => m.projectId === input.projectId && m.name === input.name)) throw new HttpError(409, "conflict", `another session in this project is already called "${input.name}"`);
      // Connecting the same session again replaces its token (the old one stops working).
      return [...others, member];
    });
    return { member: view(member), token };
  }

  async disconnect(id: string): Promise<MemberView> {
    let gone: ChannelMember | undefined;
    await this.mutate((cur) => {
      gone = cur.find((x) => x.id === id);
      if (!gone) throw new HttpError(404, "not_found", "no such channel member");
      return cur.filter((x) => x.id !== id);
    });
    return view(gone!);
  }

  /** Forgets every member bound to a session (the session was ended or could not start). */
  async forget(source: string, session: string): Promise<void> {
    await this.mutate((cur) => cur.filter((m) => !(m.source === source && m.session === session)));
  }

  /** Records that the member's folder no longer uses Claude Code's own auto-memory. */
  async markMemoryOff(id: string): Promise<void> {
    await this.mutate((cur) => cur.map((m) => (m.id === id ? { ...m, memoryOffAt: nowTimestamp() } : m)));
  }

  /**
   * A lifecycle hook call: the hook token derived from the member's channel token (or, until the session is
   * connected again, the channel token itself). It proves the runtime has its token, not that it can use its
   * inbox tools, so it is not recorded as the runtime's call.
   */
  authenticateHook(token: string): MemberView | null {
    if (!HOOK_TOKEN.test(token)) return this.authenticate(token, { record: false });
    for (const m of this.members) {
      if (hookTokenFromHash(m.tokenHash) === token) return view(m);
      if (m.pendingTokenHash && hookTokenFromHash(m.pendingTokenHash) === token) return { ...view(m), viaPending: true };
    }
    return null;
  }

  /** `record: false` for a lifecycle hook call: it proves the runtime has its token, not that it can use its inbox tools. */
  authenticate(token: string, opts: { record?: boolean } = {}): MemberView | null {
    if (!TOKEN.test(token)) return null;
    const h = hash(token);
    const m = this.members.find((x) => x.tokenHash === h || x.pendingTokenHash === h);
    if (!m) {
      // Refused either way; remembered when it is a session's replaced token (diagnosis of a stale setting).
      const old = this.members.find((x) => x.retiredTokenHashes?.includes(h));
      if (old) this.staleCalls.set(old.id, (this.deps.now ?? Date.now)());
      return null;
    }
    const call = { at: (this.deps.now ?? Date.now)(), pending: m.pendingTokenHash === h };
    if (opts.record === false) return { ...view(m), ...(call.pending ? { viaPending: true } : {}) };
    this.calls.set(m.id, call);
    // Kept on disk (at most once a minute) so a check after a Commander restart still sees the runtime's call.
    if (!m.lastCallAt || call.at - Date.parse(m.lastCallAt) > 60_000) {
      const at = new Date(call.at).toISOString();
      void this.mutate((cur) => cur.map((x) => (x.id === m.id ? { ...x, lastCallAt: at } : x))).catch(() => undefined);
    }
    return { ...view(m), ...(call.pending ? { viaPending: true } : {}) };
  }

  /** The last authenticated call of a member's runtime (in this process), and whether it used the prepared token. */
  lastCall(memberId: string): { at: number; pending: boolean } | null {
    const mem = this.calls.get(memberId);
    if (mem) return mem;
    const saved = this.members.find((m) => m.id === memberId)?.lastCallAt;
    return saved ? { at: Date.parse(saved), pending: false } : null;
  }

  /** Whose token has this SHA-256 (the hash the switch's channel check reads in an account folder): which member, and how. */
  tokenOwner(sha: string): { memberId: string; kind: "current" | "pending" | "retired" } | null {
    for (const m of this.members) {
      if (m.tokenHash === sha) return { memberId: m.id, kind: "current" };
      if (m.pendingTokenHash === sha) return { memberId: m.id, kind: "pending" };
      if (m.retiredTokenHashes?.includes(sha)) return { memberId: m.id, kind: "retired" };
    }
    return null;
  }

  /** The last refused call of this session's runtime with one of its replaced tokens (in this process). */
  lastStaleCall(memberId: string): number | null {
    return this.staleCalls.get(memberId) ?? null;
  }

  /** Prepares a token for the member's next runtime; the current one keeps working until promote(). */
  async prepareRotation(id: string): Promise<string> {
    const token = `acht_${randomBytes(32).toString("base64url")}`;
    await this.mutate((cur) => {
      if (!cur.some((x) => x.id === id)) throw new HttpError(404, "not_found", "no such channel member");
      return cur.map((m) => (m.id === id ? { ...m, pendingTokenHash: hash(token) } : m));
    });
    return token;
  }

  /** The old runtime is gone: the prepared token becomes the only one (the old token stops working). */
  async promoteRotation(id: string): Promise<boolean> {
    let done = false;
    await this.mutate((cur) =>
      cur.map((m) => {
        if (m.id !== id || !m.pendingTokenHash) return m;
        done = true;
        const { pendingTokenHash, ...rest } = m;
        return { ...rest, tokenHash: pendingTokenHash, retiredTokenHashes: [m.tokenHash, ...(m.retiredTokenHashes ?? [])].slice(0, 3) };
      }),
    );
    return done;
  }

  async discardRotation(id: string): Promise<void> {
    await this.mutate((cur) =>
      cur.map((m) => {
        if (m.id !== id || !m.pendingTokenHash) return m;
        const { pendingTokenHash: _p, ...rest } = m;
        return rest;
      }),
    );
  }

  /** Read, change and write the member list as one step, so concurrent changes never overwrite each other. */
  private async mutate(change: (cur: ChannelMember[]) => ChannelMember[]): Promise<void> {
    await this.deps.store.files.mutex.run("settings:agent-channel", async () => {
      const next = change(this.members);
      if (next === this.members || (next.length === this.members.length && next.every((m, i) => m === this.members[i]))) return;
      const v = MembersFile.parse({ schemaVersion: 1, members: next });
      await this.deps.store.files.writeJson(FILE, MembersFile, v);
      this.members = v.members;
      const ids = new Set(v.members.map((m) => m.id));
      for (const k of [...this.sent.keys()]) if (!ids.has(k)) this.sent.delete(k);
    });
  }

  // ---- what members can do ---------------------------------------------------

  /** The owner's whole picture of the project's agents, as one session sees it. */
  async overview(me: MemberView): Promise<{ you: string; messageable: Array<{ name: string; where: string }>; others: RosterEntry[] }> {
    const peers = this.peers(me);
    const others = this.deps.roster ? await this.deps.roster(me.projectId as ProjectId).catch(() => []) : [];
    return {
      you: me.name,
      messageable: peers.map((p) => ({ name: p.name, where: p.source === "commander" ? "Claude Code session started from Commander" : `Claude Code session ${p.source}/${p.session}` })),
      // A session that is already a member is listed above, not again here.
      others: others.filter((o) => !(o.kind === "session" && peers.some((p) => `${p.source}/${p.session}` === o.name)) && !(o.kind === "session" && o.name === `${me.source}/${me.session}`)),
    };
  }

  peers(me: MemberView): MemberView[] {
    return this.list(me.projectId).filter((m) => m.id !== me.id);
  }

  private checkWrite(me: MemberView): void {
    if (this.deps.paused()) throw new HttpError(423, "unavailable", "AI actions are paused by the owner (Backup & Recovery).", true);
    const now = (this.deps.now ?? Date.now)();
    const recent = (this.sent.get(me.id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= (this.deps.perMinute ?? 20)) throw new HttpError(429, "unavailable", "too many channel messages this minute; wait and try again", true);
    recent.push(now);
    this.sent.set(me.id, recent);
  }

  private actor(me: MemberView): ActorRef {
    return { kind: "agent", id: `claude-code:${me.name}`, displayName: me.name };
  }

  /** The project's shared agent log: one session titled "Agent channel", opened on first use. */
  private async logSession(projectId: ProjectId): Promise<SessionId> {
    return this.deps.store.files.mutex.run(`agent-channel-log:${projectId}`, async () => {
      const found = (await this.deps.store.listSessions(projectId)).find((s) => s.title === LOG_TITLE && s.status === "open");
      if (found) return found.id;
      const s = await this.deps.store.openSession(projectId, { title: LOG_TITLE }, { kind: "service", id: "commander:agent-channel", displayName: "Commander" });
      return s.id;
    });
  }

  private async post(me: MemberView, text: string, to?: MemberView): Promise<Message> {
    const pid = me.projectId as ProjectId;
    const sid = await this.logSession(pid);
    const res = await this.deps.store.appendMessage(pid, sid, {
      sender: this.actor(me),
      recipients: to ? [this.actor(to)] : [],
      kind: "chat",
      content: { type: "text", text },
    });
    this.deps.notify(pid);
    return res.message;
  }

  private requireComms(): ChannelComms {
    if (!this.deps.comms) throw new HttpError(503, "unavailable", "messaging is not available on this server", true);
    return this.deps.comms;
  }

  /**
   * Sends a message to another agent of the project through the dispatcher: persisted first, then the
   * receiver is told only when its terminal is verified to be idle (never a paste into a prompt or a
   * shell), and it counts as delivered only when the receiver's own runtime reads it.
   */
  async send(me: MemberView, to: string, text: string, idempotencyKey: string, action?: string | undefined, extra: { priority?: "high" | "normal" | "low" | undefined; refs?: string[] | undefined; ttlMinutes?: number | undefined } = {}): Promise<{ message: MessageView; duplicate: boolean }> {
    const peer = this.peers(me).find((p) => p.name === to);
    if (!peer) throw new HttpError(404, "not_found", `no agent called "${to}" in this project. Call list_agents to see who is connected.`);
    if (this.deps.paused()) throw new HttpError(423, "unavailable", "AI actions are paused by the owner (Backup & Recovery).", true);
    const c = this.requireComms();
    const self = await c.identity(me);
    const target = await c.identity(peer);
    return c.dispatcher.submit({ projectId: me.projectId, from: { kind: "agent", id: self.agentId, name: me.name }, to: target.agentId, text, idempotencyKey, ...(action ? { action, kind: "request" as const } : {}), priority: extra.priority, refs: extra.refs, ttlMinutes: extra.ttlMinutes });
  }

  /** Withdraws a message this session sent that the receiver has not read yet. */
  async cancel(me: MemberView, messageId: string, reason?: string | undefined): Promise<MessageView> {
    const c = this.requireComms();
    const self = await c.identity(me);
    return c.dispatcher.cancel({ kind: "agent", id: self.agentId, name: me.name }, messageId, reason);
  }

  /** This session's inbox: reading it is the receiver acknowledgment. */
  async inbox(me: MemberView, limit: number): Promise<{ new: Array<MessageView & { text: string }>; readButUnanswered: Array<MessageView & { text: string }>; held: Awaited<ReturnType<Dispatcher["held"]>> }> {
    const c = this.requireComms();
    const self = await c.identity(me);
    const fresh = await c.dispatcher.receive(self, { limit });
    return { new: fresh, readButUnanswered: c.dispatcher.open(self, 20).filter((m) => !fresh.some((f) => f.id === m.id)), held: await c.dispatcher.held(self) };
  }

  async reply(me: MemberView, messageId: string, text: string, idempotencyKey?: string | undefined): Promise<{ reply: MessageView; duplicate: boolean }> {
    const c = this.requireComms();
    return c.dispatcher.reply(await c.identity(me), messageId, text, idempotencyKey);
  }

  async action(me: MemberView, messageId: string, state: ActionState, note?: string | undefined, evidence?: string | undefined): Promise<MessageView> {
    const c = this.requireComms();
    return c.dispatcher.actionUpdate(await c.identity(me), messageId, state, note, evidence);
  }

  /** Messages this session sent, with their delivery and reply state. */
  async sentStatus(me: MemberView, messageId?: string | undefined): Promise<MessageView[]> {
    const c = this.requireComms();
    const self = await c.identity(me);
    return c.dispatcher.list({ senderId: self.agentId, ...(messageId ? {} : { limit: 30 }) }).filter((m) => !messageId || m.id === messageId);
  }

  /** The dispatcher's copy of a message in the project's shared log (the owner reads it there). */
  async mirror(m: MessageState): Promise<string> {
    const pid = m.projectId as ProjectId;
    const sid = await this.logSession(pid);
    const kind = m.from.kind === "owner" ? "owner" : m.from.kind === "advisor" ? "external" : m.from.kind === "agent" ? "agent" : "service";
    const actorId = (m.from.kind === "agent" ? `claude-code:${m.from.name}` : m.from.id).replace(/[^A-Za-z0-9_.:-]/g, "_").replace(/^[^A-Za-z0-9]/, "x").slice(0, 128);
    const sender: ActorRef = { kind, id: actorId, displayName: m.from.name.slice(0, 120) };
    const tag = m.from.kind === "advisor" ? "[advisor, advice only] " : m.kind === "request" ? "[request] " : "";
    const res = await this.deps.store.appendMessage(pid, sid, {
      id: MessageId.parse(`msg_${m.id.slice(3)}`),
      sender,
      recipients: [{ kind: m.to.agentId.startsWith("principal:") ? "external" : "agent", id: m.to.name.replace(/[^A-Za-z0-9_.:-]/g, "_").replace(/^[^A-Za-z0-9]/, "x").slice(0, 128) || "unknown", displayName: m.to.name.slice(0, 120) }],
      kind: m.kind === "request" ? "instruction" : "chat",
      content: { type: "text", text: `${tag}${m.text}`.slice(0, 60_000) },
    });
    this.deps.notify(pid);
    return res.message.id;
  }

  async note(me: MemberView, text: string): Promise<{ logged: string }> {
    this.checkWrite(me);
    const msg = await this.post(me, text);
    return { logged: msg.id };
  }

  /** The shared log as the owner sees it on the project screen. */
  async recent(projectId: ProjectId, limit: number): Promise<Array<{ id: string; from: string; to: string[]; at: string; text: string }>> {
    const s = (await this.deps.store.listSessions(projectId)).find((x) => x.title === LOG_TITLE && x.status === "open");
    if (!s) return [];
    const msgs = await this.deps.store.listMessages(projectId, s.id);
    return msgs.slice(-limit).map((m) => ({
      id: m.id,
      from: m.sender.displayName ?? m.sender.id,
      to: m.recipients.map((r) => r.displayName ?? r.id),
      at: m.timestamp,
      text: m.content.type === "text" ? m.content.text.slice(0, 4000) : `[${m.content.type}]`,
    }));
  }

  async readLog(me: MemberView, limit: number): Promise<Array<{ from: string; to: string[]; at: string; text: string }>> {
    const pid = me.projectId as ProjectId;
    const s = (await this.deps.store.listSessions(pid)).find((x) => x.title === LOG_TITLE && x.status === "open");
    if (!s) return [];
    const msgs = await this.deps.store.listMessages(pid, s.id);
    return msgs.slice(-limit).map((m) => ({
      from: m.sender.displayName ?? m.sender.id,
      to: m.recipients.map((r) => r.displayName ?? r.id),
      at: m.timestamp,
      text: m.content.type === "text" ? m.content.text : `[${m.content.type}]`,
    }));
  }
}
