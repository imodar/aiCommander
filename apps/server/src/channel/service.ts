import { createHash, randomBytes } from "node:crypto";
import { type ActorRef, type Message, type ProjectId, type SessionId, nowTimestamp } from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { z } from "zod";
import { HttpError } from "../http/errors";
import { NAME } from "../direct/tmux";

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
});
export type ChannelMember = z.infer<typeof ChannelMember>;
const MembersFile = z.strictObject({ schemaVersion: z.literal(1), members: z.array(ChannelMember).max(500) });

export type MemberView = Omit<ChannelMember, "tokenHash">;
const view = ({ tokenHash: _t, ...m }: ChannelMember): MemberView => m;

/** Drops C0/C1 control characters (ESC, CR, ...) and DEL; keeps tab and line feed. */
export const plainText = (t: string): string => t.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const TOKEN = /^acht_[A-Za-z0-9_-]{43}$/;

export interface ChannelDeps {
  store: CommanderStore;
  /** Types a message into a native session (tmux), exactly as given, then Enter. */
  deliver: (source: string, session: string, text: string) => Promise<void>;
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

  authenticate(token: string): MemberView | null {
    if (!TOKEN.test(token)) return null;
    const h = hash(token);
    const m = this.members.find((x) => x.tokenHash === h);
    return m ? view(m) : null;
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

  /** Types the message into the other session (as a paste, then Enter) and records it in the shared log. */
  async send(me: MemberView, to: string, text: string): Promise<{ delivered: true; to: string; logged: string }> {
    const peer = this.peers(me).find((p) => p.name === to);
    if (!peer) throw new HttpError(404, "not_found", `no agent called "${to}" in this project. Call list_agents to see who is connected.`);
    this.checkWrite(me);
    // Control characters (ESC above all) could end the paste early and turn the rest into keystrokes
    // in the other session. Only plain text, tabs and line breaks are delivered.
    const clean = plainText(text);
    if (!clean.trim()) throw new HttpError(400, "invalid_input", "the message is empty after removing control characters");
    await this.deps.deliver(peer.source, peer.session, `[from ${me.name} via Commander] ${clean}`);
    const msg = await this.post(me, clean, peer);
    return { delivered: true, to, logged: msg.id };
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
