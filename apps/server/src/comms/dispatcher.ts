import { randomBytes } from "node:crypto";
import { HttpError } from "../http/errors";
import type { AgentIdentity, AgentRegistry } from "./identity";
import { type ActionState, isClosed, type Priority, type CommsJournal, type MessageState, type Sender, COMMS_ID, commsId, contentHash } from "./journal";
import { classifyPane, type PaneObservation, type PaneVerdict, WAKE_TEXT } from "./pane";

/*
 * One dispatcher for every message Commander carries to a native agent session: from another agent
 * (Agent Channel), from an external advisor (MCP), and from the owner's Commander actions.
 *
 *   submit   -> persisted in the journal (fsync) before anything else happens
 *            -> mirrored into the project's "Agent channel" log so the owner sees it
 *   pump     -> per receiver, one step at a time: if the receiver's terminal is verified to be Claude
 *               Code's empty input box, a fixed wake line (no content, no digits) is typed; anything
 *               else (busy, permission prompt, dialog, someone typing, a shell, unknown, switching,
 *               HOLD) leaves the message queued with that reason
 *   receive  -> the receiver's own runtime reads its inbox with its own channel credential: that read
 *               is the receiver acknowledgment
 *   reply    -> a new message correlated to the first one; the requested action (if any) is tracked
 *               separately from delivery and from the reply
 *
 * A message stored is not a message delivered, and a reply is not executed work: the states are kept
 * apart (journal.ts). Wake outcomes that were not recorded (Commander stopped) are "uncertain" and are
 * reconciled against the screen before anything is typed again.
 */

export interface WakeTransport {
  /** The receiver's pane: what runs there and its last lines. Read-only. */
  observe(agent: AgentIdentity): Promise<PaneObservation>;
  /** Pastes exactly `text` (bracketed paste) into the pane. Never presses Enter. */
  paste(agent: AgentIdentity, text: string): Promise<void>;
  /** Presses Enter once. */
  enter(agent: AgentIdentity): Promise<void>;
}

export type ProjectControl = "none" | "hold" | "freeze" | "stop";

export interface DispatchPolicy {
  /** Commander's emergency pause (Backup & Recovery). */
  paused(): boolean;
  projectStatus(projectId: string): Promise<"active" | "paused" | "archived" | null>;
  /** The project's own control state (HOLD / FREEZE / STOP), set by the owner. */
  control(projectId: string): ProjectControl;
  /** Extra sender restriction (for example, which projects an external client may reach). */
  mayReach?(from: Sender, projectId: string): boolean;
}

export interface DispatcherDeps {
  journal: CommsJournal;
  agents: AgentRegistry;
  transport: WakeTransport;
  policy: DispatchPolicy;
  /** Writes the message into the project's shared log; returns that log message's id. */
  mirror?: (m: MessageState) => Promise<string>;
  notify?: (projectId: string) => void;
  /** Whether this agent's runtime can read its inbox now (connected to the Agent Channel). */
  canReceive(agent: AgentIdentity): boolean;
  /**
   * Why a connected runtime still cannot use its inbox tools (its agent definition hides them), from the last
   * reading; null when not known to be blocked. Read-only and never blocks delivery: it only explains a wait.
   */
  inboxBlocked?(agent: AgentIdentity): string | null;
  /** A receiver answered a message (called once per new reply, after it is stored). */
  onReplied?(original: MessageView, reply: MessageView): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Minimum time between two wakes of the same receiver while its read has not come (default 90 s). */
  wakeCooldownMs?: number;
  /** Wakes per message before it is left for an incident instead of typed again (default 3). */
  maxWakes?: number;
  perMinute?: number;
  /** Unread messages one receiver may have from automated senders (default 200). */
  maxQueued?: number;
  /** An unread message older than this is closed as failed ("expired"), so the journal stays bounded (default 7 days). */
  unreadTtlMs?: number;
}

export interface SubmitInput {
  projectId: string;
  from: Sender;
  /** Agent name in the project (orch, tl, ...) or agent id. */
  to: string;
  text: string;
  kind?: "message" | "request";
  action?: string | undefined;
  /** Required for every automated sender; the same key with the same content is the same message. */
  idempotencyKey: string;
  replyTo?: string | undefined;
  /** Display name when `to` is a person or client ("principal:<id>"), not an agent. */
  toName?: string | undefined;
  /** Default normal. critical is for the owner and Commander only. */
  priority?: Priority | undefined;
  /** Related task or instruction references (task ids, PR numbers). */
  refs?: string[] | undefined;
  /** Close it as expired if it is not read within this many minutes. */
  ttlMinutes?: number | undefined;
}

export interface MessageView {
  id: string;
  projectId: string;
  from: Sender;
  /** How the receiver must weigh it. Derived from the authenticated sender, never from the text. */
  authority: "owner-instruction" | "owner-delegated" | "advice" | "peer-request" | "commander-notice";
  to: { agentId: string; name: string };
  kind: "message" | "request";
  action?: string | undefined;
  replyTo?: string | undefined;
  status: MessageState["status"];
  waitReason?: string | undefined;
  submittedAt: string;
  receivedAt?: string | undefined;
  repliedAt?: string | undefined;
  replies: string[];
  actionState?: ActionState | undefined;
  actionNote?: string | undefined;
  /** When the receiver last reported on the action. */
  actionAt?: string | undefined;
  wakes: number;
  lastWake?: MessageState["lastWake"];
  failedReason?: string | undefined;
  priority: Priority;
  refs?: string[] | undefined;
  correlationId: string;
  expiresAt?: string | undefined;
  /**
   * The four acknowledgments, each with its time (null: not yet). transport: Commander stored it; agent: the
   * receiver's own runtime read it (check_inbox with its token); execution: the receiver accepted the
   * requested action; completion: it reported the action done (with its evidence, as given).
   */
  acks: { transport: string; agent: string | null; execution: string | null; completion: { at: string; evidence: string | null } | null };
  cancelledAt?: string | undefined;
  /** Told through its hooks (no typing): count and last time. */
  notices: number;
  notifiedAt?: string | undefined;
}

const RANK: Record<Priority, number> = { critical: 0, high: 1, normal: 2, low: 3 };
const byPriority = (a: MessageState, b: MessageState) => RANK[a.priority] - RANK[b.priority] || a.submittedAt.localeCompare(b.submittedAt);

export const authorityOf = (from: Sender): MessageView["authority"] =>
  from.kind === "owner" ? "owner-instruction" : from.kind === "advisor" ? (from.delegation ? "owner-delegated" : "advice") : from.kind === "agent" ? "peer-request" : "commander-notice";

const KEY = /^[\x21-\x7e]{8,128}$/;
const PRINCIPAL = "principal:";

export class Dispatcher {
  private readonly chains = new Map<string, Promise<void>>();
  private readonly waits = new Map<string, string>();
  private readonly sent = new Map<string, number[]>();
  private readonly lastWakeAt = new Map<string, number>();
  /** The last screen verdict per receiver (for the project screen and the incident rules). */
  readonly lastVerdict = new Map<string, PaneVerdict & { at: string }>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: DispatcherDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  view(m: MessageState): MessageView {
    return {
      id: m.id,
      projectId: m.projectId,
      from: m.from,
      authority: authorityOf(m.from),
      to: m.to,
      kind: m.kind,
      action: m.action,
      replyTo: m.replyTo,
      status: m.status,
      waitReason: this.waits.get(m.id),
      submittedAt: m.submittedAt,
      receivedAt: m.receivedAt,
      repliedAt: m.repliedAt,
      replies: m.replies,
      actionState: m.actionState,
      actionNote: m.actionNote,
      actionAt: m.actionAt,
      wakes: m.wakes,
      lastWake: m.lastWake,
      failedReason: m.failedReason,
      priority: m.priority,
      refs: m.refs,
      correlationId: m.correlationId,
      expiresAt: m.expiresAt,
      acks: {
        transport: m.submittedAt,
        agent: m.receivedAt ?? null,
        execution: m.kind === "request" ? (m.acceptedAt ?? null) : null,
        completion: m.completedAt ? { at: m.completedAt, evidence: m.completionEvidence ?? null } : null,
      },
      cancelledAt: m.cancelledAt,
      notices: m.notices ?? 0,
      notifiedAt: m.notifiedAt,
    };
  }

  get(id: string): MessageState | null {
    return this.deps.journal.state.get(id) ?? null;
  }

  list(filter: { projectId?: string; agentId?: string; senderId?: string; open?: boolean; limit?: number } = {}): MessageView[] {
    const out: MessageView[] = [];
    for (const m of this.deps.journal.state.values()) {
      if (filter.projectId && m.projectId !== filter.projectId) continue;
      if (filter.agentId && m.to.agentId !== filter.agentId) continue;
      if (filter.senderId && m.from.id !== filter.senderId) continue;
      if (filter.open && (m.status === "replied" || isClosed(m))) continue;
      out.push(this.view(m));
    }
    out.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
    return filter.limit ? out.slice(-filter.limit) : out;
  }

  private limit(from: Sender): void {
    if (from.kind === "owner") return;
    const now = this.now();
    const recent = (this.sent.get(from.id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= (this.deps.perMinute ?? 20)) throw new HttpError(429, "unavailable", "too many messages this minute; wait and try again", true);
    recent.push(now);
    this.sent.set(from.id, recent);
  }

  /** Persists a message (idempotent per sender and key) and starts its delivery. */
  async submit(input: SubmitInput): Promise<{ message: MessageView; duplicate: boolean }> {
    const text = input.text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
    if (!text.trim()) throw new HttpError(400, "invalid_input", "the message is empty");
    if (!KEY.test(input.idempotencyKey)) throw new HttpError(400, "invalid_input", "idempotencyKey: 8-128 printable characters, required so a retry is never a second message");
    const kind = input.kind ?? (input.action ? "request" : "message");
    const id = commsId(input.from.id, input.idempotencyKey);
    const existing = this.get(id);
    const agent = AGENT_LIKE.test(input.to) ? this.deps.agents.get(input.to) : this.deps.agents.byName(input.projectId, input.to);
    const to = agent && agent.projectId === input.projectId ? { agentId: agent.agentId, name: agent.name } : input.to.startsWith(PRINCIPAL) && input.replyTo ? { agentId: input.to.slice(0, 40), name: (input.toName ?? input.to.slice(PRINCIPAL.length)).slice(0, 64) } : null;
    if (existing) {
      const same = to && contentHash({ from: input.from, to, text, kind, action: input.action, replyTo: input.replyTo }) === existing.hash;
      if (!same) throw new HttpError(409, "conflict", "this idempotencyKey was already used for a different message");
      return { message: this.view(existing), duplicate: true };
    }
    if (!to) throw new HttpError(404, "not_found", `no agent called "${input.to}" in this project. Messages go to existing sessions only; nothing is started for them.`);
    if (input.replyTo && !COMMS_ID.test(input.replyTo)) throw new HttpError(400, "invalid_input", "replyTo is not a message id");
    // An answer to the owner's own message is a result of the owner's request: it is never blocked by
    // the pause or STOP that would stop new automated messages.
    const answersOwner = !!input.replyTo && this.get(input.replyTo)?.from.kind === "owner" && kind === "message";
    if (!answersOwner) await this.authorize(input.from, input.projectId, kind);
    const priority = input.priority ?? "normal";
    if (priority === "critical" && input.from.kind !== "owner" && input.from.kind !== "service") throw new HttpError(403, "forbidden", "critical priority is for the owner and Commander only; use high");
    const refs = (input.refs ?? []).map((r) => r.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 80)).filter(Boolean).slice(0, 5);
    const ttl = input.ttlMinutes !== undefined ? Math.min(Math.max(Math.round(input.ttlMinutes), 1), 7 * 24 * 60) : null;
    this.limit(input.from);
    if (!to.agentId.startsWith(PRINCIPAL) && input.from.kind !== "owner" && this.unread(to.agentId).length >= (this.deps.maxQueued ?? 200)) {
      throw new HttpError(429, "unavailable", `${to.name} already has ${this.deps.maxQueued ?? 200} unread messages; wait until it reads them`, true);
    }
    const hash = contentHash({ from: input.from, to, text, kind, action: input.action, replyTo: input.replyTo });
    const once = await this.deps.journal.submitOnce({
      t: "submitted",
      at: this.iso(),
      id,
      key: input.idempotencyKey,
      hash,
      projectId: input.projectId,
      from: input.from,
      to,
      text,
      kind,
      ...(input.action ? { action: input.action.slice(0, 500) } : {}),
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      ...(priority !== "normal" ? { priority } : {}),
      ...(refs.length ? { refs } : {}),
      ...(ttl ? { expiresAt: new Date(this.now() + ttl * 60_000).toISOString() } : {}),
    });
    if (!once.inserted) {
      if (once.message.hash !== hash) throw new HttpError(409, "conflict", "this idempotencyKey was already used for a different message");
      return { message: this.view(once.message), duplicate: true };
    }
    const m = once.message;
    await this.mirrorOne(m);
    this.deps.notify?.(input.projectId);
    if (!to.agentId.startsWith(PRINCIPAL)) this.kick(to.agentId);
    return { message: this.view(m), duplicate: false };
  }

  /** Project scope, emergency pause, project status and the project's own HOLD / FREEZE / STOP. */
  private async authorize(from: Sender, projectId: string, kind: "message" | "request"): Promise<void> {
    const automated = from.kind !== "owner";
    if (this.deps.policy.mayReach && !this.deps.policy.mayReach(from, projectId)) throw new HttpError(403, "forbidden", "this sender may not message agents of that project");
    if (automated && this.deps.policy.paused()) throw new HttpError(423, "unavailable", "AI actions are paused by the owner (Backup & Recovery).", true);
    const status = await this.deps.policy.projectStatus(projectId);
    if (status === null) throw new HttpError(404, "not_found", "no such project");
    if (status === "archived") throw new HttpError(409, "conflict", "the project is archived");
    const control = this.deps.policy.control(projectId);
    if (automated && control === "stop") throw new HttpError(423, "unavailable", "the project is under STOP: only the owner can message its agents", false);
    if (automated && control === "freeze" && kind === "request") throw new HttpError(423, "unavailable", "the project is under FREEZE: requests for action are refused; plain messages are still delivered", false);
  }

  private async mirrorOne(m: MessageState): Promise<void> {
    if (m.mirrored || !this.deps.mirror) return;
    try {
      const logId = await this.deps.mirror(m);
      await this.deps.journal.append({ t: "mirrored", at: this.iso(), id: m.id, logMessageId: logId.slice(0, 40) });
    } catch {
      /* retried by the next pump; delivery does not wait for the copy */
    }
  }

  // ---- delivery --------------------------------------------------------------

  /** Messages for this receiver that its runtime has not read yet, oldest first. */
  private unread(agentId: string): MessageState[] {
    return [...this.deps.journal.state.values()].filter((m) => m.to.agentId === agentId && !m.receivedAt && !isClosed(m)).sort(byPriority);
  }

  /** Starts one delivery pass for a receiver (serialized per receiver; other receivers are not blocked). */
  kick(agentId: string): Promise<void> {
    const prev = this.chains.get(agentId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => this.deliver(agentId));
    this.chains.set(agentId, run);
    void run.finally(() => {
      if (this.chains.get(agentId) === run) this.chains.delete(agentId);
    }).catch(() => {});
    return run;
  }

  /** One pass over every receiver with unread messages (the server loop, independent of any browser). */
  async pump(): Promise<void> {
    const receivers = new Set<string>();
    const ttl = this.deps.unreadTtlMs ?? 7 * 86_400_000;
    for (const m of [...this.deps.journal.state.values()]) {
      if (!m.receivedAt && !isClosed(m) && m.expiresAt && this.now() > Date.parse(m.expiresAt)) {
        await this.deps.journal.append({ t: "expired", at: this.iso(), id: m.id, reason: `not read before ${m.expiresAt}` });
        this.deps.notify?.(m.projectId);
        continue;
      }
      if (!m.receivedAt && !isClosed(m) && this.now() - Date.parse(m.submittedAt) > ttl) {
        await this.deps.journal.append({ t: "expired", at: this.iso(), id: m.id, reason: `not read within ${Math.round(ttl / 86_400_000)} days` });
        continue;
      }
      if (!m.mirrored) await this.mirrorOne(m);
      if (!m.receivedAt && !isClosed(m) && !m.to.agentId.startsWith(PRINCIPAL)) receivers.add(m.to.agentId);
    }
    await Promise.all([...receivers].map((a) => this.kick(a)));
  }

  start(intervalMs = 5000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.pump().catch(() => {}), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private wait(ids: MessageState[], reason: string): void {
    for (const m of ids) this.waits.set(m.id, reason);
  }

  /** Unread messages this receiver may get now; the others are held with their reason (pause, HOLD, STOP, paused project). */
  private async eligible(agent: AgentIdentity): Promise<MessageState[]> {
    const pending = this.unread(agent.agentId);
    if (!pending.length) return pending;
    const control = this.deps.policy.control(agent.projectId);
    const ownerOnly = (m: MessageState) => m.from.kind === "owner";
    let eligible = pending;
    if (this.deps.policy.paused()) eligible = eligible.filter(ownerOnly);
    if (control === "hold" || control === "stop") eligible = eligible.filter(ownerOnly);
    if (control === "freeze") eligible = eligible.filter((m) => m.kind === "message" || ownerOnly(m));
    const status = await this.deps.policy.projectStatus(agent.projectId);
    if (status === "paused") eligible = eligible.filter((m) => m.kind === "message" || ownerOnly(m));
    const held = pending.filter((m) => !eligible.includes(m));
    if (held.length) this.wait(held, this.deps.policy.paused() ? "AI actions are paused" : control !== "none" ? `the project is under ${control.toUpperCase()}` : "the project is paused: requests wait for resume");
    return eligible;
  }

  private async deliver(agentId: string): Promise<void> {
    const pending = this.unread(agentId);
    if (!pending.length) return;
    const agent = this.deps.agents.get(agentId);
    if (!agent) {
      for (const m of pending) await this.deps.journal.append({ t: "failed", at: this.iso(), id: m.id, reason: "the receiving agent no longer exists in Commander" });
      return;
    }
    const pid = agent.projectId;
    const eligible = await this.eligible(agent);
    if (!eligible.length) return;
    if (agent.binding.state === "switching") return this.wait(eligible, "the receiver is switching accounts; held until the new runtime is verified");
    if (!this.deps.canReceive(agent)) return this.wait(eligible, "the receiver is not connected to the Agent Channel, so it cannot read its inbox");

    // A wake already typed for this runtime generation: wait for the read, within bounds.
    const now = this.now();
    const cooldown = this.deps.wakeCooldownMs ?? 90_000;
    const max = this.deps.maxWakes ?? 3;
    const fresh = eligible.filter((m) => !(m.lastWake && m.lastWake.generation === agent.binding.generation && m.lastWake.result === "submitted" && now - Date.parse(m.lastWake.at) < cooldown));
    const blocked = this.deps.inboxBlocked?.(agent) ?? null;
    if (!fresh.length) return this.wait(eligible, blocked ? `woken, but ${blocked}` : "woken; waiting for the receiver to read its inbox");
    const exhausted = fresh.filter((m) => m.wakes >= max && m.lastWake?.generation === agent.binding.generation);
    if (exhausted.length === fresh.length) return this.wait(fresh, blocked ? `woken ${max} times without a read: ${blocked}` : `woken ${max} times without a read: needs attention (its screen shows what it answered; a session whose commander tools did not load cannot read its inbox until it is restarted)`);
    // Reconcile first (read-only): what does the receiver's terminal show now?
    let v: PaneVerdict;
    try {
      v = classifyPane(await this.deps.transport.observe(agent));
    } catch (e) {
      return this.wait(fresh, `the receiver's terminal could not be read: ${e instanceof Error ? e.message.slice(0, 120) : "error"}`);
    }
    this.lastVerdict.set(agentId, { ...v, at: new Date(now).toISOString() });
    if (v.cls === "claude-typing" && /Commander inbox/i.test(v.input ?? "")) return this.wait(fresh, "an earlier wake line is still in the receiver's input box (not submitted); nothing more is typed");
    if (v.cls === "claude-busy") return this.wait(fresh, "the receiver is working; it is told when the turn ends (Stop hook) or woken once it is idle");
    if (v.cls !== "claude-idle") return this.wait(fresh, `not delivered: ${v.reason}`);
    const last = this.lastWakeAt.get(agentId) ?? 0;
    if (now - last < Math.min(cooldown, 15_000)) return this.wait(fresh, "waiting before the next wake");

    const wakeId = `wk_${randomBytes(8).toString("hex")}`;
    const ids = fresh.filter((m) => !exhausted.includes(m)).map((m) => m.id);
    this.lastWakeAt.set(agentId, now);
    await this.deps.journal.append({ t: "wake", at: this.iso(), wakeId, agentId, generation: agent.binding.generation, ids });
    const result = await this.wake(agent);
    await this.deps.journal.append({ t: "wake_result", at: this.iso(), wakeId, result: result.result, reason: result.reason.slice(0, 300) });
    this.wait(fresh, result.result === "submitted" ? (blocked ? `woken, but ${blocked}` : "woken; waiting for the receiver to read its inbox") : result.reason);
    this.deps.notify?.(pid);
  }

  /** Paste the fixed line, check it is exactly what the input box shows, only then press Enter, then check. */
  private async wake(agent: AgentIdentity): Promise<{ result: "submitted" | "not_typed" | "uncertain"; reason: string }> {
    try {
      await this.deps.transport.paste(agent, WAKE_TEXT);
    } catch (e) {
      return { result: "uncertain", reason: `the paste may not have reached the terminal: ${e instanceof Error ? e.message.slice(0, 120) : "error"}` };
    }
    await this.sleep(350);
    const before = classifyPane(await this.deps.transport.observe(agent).catch(() => ({ command: "", lines: null })));
    const norm = (s: string) => s.replace(/\s+/g, "");
    if (before.cls !== "claude-typing" || norm(before.input ?? "") !== norm(WAKE_TEXT)) {
      return { result: "uncertain", reason: `after the paste the input box did not show exactly the wake line (${before.reason}); Enter was not pressed` };
    }
    await this.deps.transport.enter(agent);
    for (let i = 0; i < 8; i++) {
      await this.sleep(500);
      const after = classifyPane(await this.deps.transport.observe(agent).catch(() => ({ command: "", lines: null })));
      if (after.cls === "claude-busy" || after.cls === "claude-idle" || (after.cls === "claude-typing" && !/Commander inbox/i.test(after.input ?? ""))) return { result: "submitted", reason: "the wake line was submitted" };
      if (after.cls === "claude-permission" || after.cls === "claude-dialog") return { result: "submitted", reason: `the wake line was submitted; the receiver now shows: ${after.reason}` };
    }
    return { result: "uncertain", reason: "Enter was pressed but the wake line still shows in the input box" };
  }

  // ---- receiver side ---------------------------------------------------------

  /** The receiver's own runtime reads its inbox. Reading is the acknowledgment (bound to its generation). */
  async receive(agent: AgentIdentity, opts: { limit?: number; via?: "inbox" | "hook" } = {}): Promise<Array<MessageView & { text: string }>> {
    const out: Array<MessageView & { text: string }> = [];
    for (const m of (await this.eligible(agent)).slice(0, opts.limit ?? 20)) {
      await this.deps.journal.append({ t: "received", at: this.iso(), id: m.id, agentId: agent.agentId, generation: agent.binding.generation, via: opts.via ?? "inbox" });
      this.waits.delete(m.id);
      out.push({ ...this.view(this.get(m.id)!), text: m.text });
    }
    if (out.length) this.deps.notify?.(agent.projectId);
    return out;
  }

  /**
   * Unread messages to this receiver that are held now (owner's pause, HOLD / FREEZE / STOP, paused project),
   * with the reason: an inbox must say they exist, or the receiver believes it has nothing.
   */
  async held(agent: AgentIdentity): Promise<Array<{ id: string; from: string; kind: "message" | "request"; priority: Priority; submittedAt: string; reason: string }>> {
    const el = await this.eligible(agent);
    return this.unread(agent.agentId)
      .filter((m) => !el.includes(m))
      .map((m) => ({ id: m.id, from: m.from.name, kind: m.kind, priority: m.priority, submittedAt: m.submittedAt, reason: this.waits.get(m.id) ?? "held" }));
  }

  /**
   * Where a message's time went, step by step, from the journal: stored, each wake attempt and its result,
   * each hook notice, the receiver's own read, its replies and action reports, a close. The last entry is why
   * it waits now, when it does.
   */
  timeline(id: string): Array<{ at: string; step: string; detail: string }> | null {
    const m = this.get(id);
    if (!m) return null;
    const VIA = { post_tool: "after a tool call", stop: "at the end of its turn", session_start: "at its session start", prompt: "with a prompt" } as const;
    const out: Array<{ at: string; step: string; detail: string }> = [];
    let n = 0;
    for (const e of this.deps.journal.eventsOf(id)) {
      switch (e.t) {
        case "submitted":
          out.push({ at: e.at, step: "stored", detail: `from ${e.from.name} (${authorityOf(e.from)}) to ${e.to.name}, ${e.priority ?? "normal"} priority${e.action ? `, asks: ${e.action}` : ""}` });
          break;
        case "mirrored":
          out.push({ at: e.at, step: "copied to the shared log", detail: "" });
          break;
        case "wake":
          out.push({ at: e.at, step: `wake ${++n}`, detail: `the wake line was typed into ${m.to.name}'s empty input box (runtime generation ${e.generation})` });
          break;
        case "wake_result":
          out.push({ at: e.at, step: `wake ${n} result`, detail: `${e.result}: ${e.reason}` });
          break;
        case "notified":
          out.push({ at: e.at, step: "told through its hooks", detail: `${VIA[e.via]}; nothing typed` });
          break;
        case "received":
          out.push({ at: e.at, step: "read by the receiver", detail: `its own runtime (generation ${e.generation}) called ${e.via === "hook" ? "a hook" : "check_inbox"}` });
          break;
        case "replied":
          out.push({ at: e.at, step: "answered", detail: `reply ${e.replyId}` });
          break;
        case "action":
          out.push({ at: e.at, step: `action ${e.state}`, detail: [e.note, e.evidence ? `evidence: ${e.evidence}` : ""].filter(Boolean).join("; ").slice(0, 400) });
          break;
        case "failed":
        case "expired":
          out.push({ at: e.at, step: e.t, detail: e.reason });
          break;
        case "cancelled":
          out.push({ at: e.at, step: "withdrawn", detail: `by ${e.by}${e.reason ? `: ${e.reason}` : ""}` });
          break;
      }
    }
    const wait = this.waits.get(id);
    if (wait && !m.receivedAt && !isClosed(m)) out.push({ at: this.iso(), step: "waiting now", detail: wait });
    return out;
  }

  /** Messages already read but not answered (a session can look at them again). */
  open(agent: AgentIdentity, limit = 20): Array<MessageView & { text: string }> {
    return [...this.deps.journal.state.values()]
      .filter((m) => m.to.agentId === agent.agentId && m.receivedAt && m.status === "received")
      .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))
      .slice(-limit)
      .map((m) => ({ ...this.view(m), text: m.text }));
  }

  pendingCount(agentId: string): number {
    return this.unread(agentId).length;
  }

  /** A correlated answer from the receiver, delivered back to the sender (an agent) or kept for it (owner, advisor). */
  async reply(agent: AgentIdentity, messageId: string, text: string, idempotencyKey?: string | undefined): Promise<{ reply: MessageView; duplicate: boolean }> {
    const m = this.get(messageId);
    if (!m || m.to.agentId !== agent.agentId) throw new HttpError(404, "not_found", "no message with that id was sent to you");
    const from: Sender = { kind: "agent", id: agent.agentId, name: agent.name };
    const to = m.from.kind === "agent" ? m.from.id : `${PRINCIPAL}${m.from.id}`;
    const r = await this.submit({ projectId: m.projectId, from, to, toName: m.from.name, text, kind: "message", idempotencyKey: idempotencyKey ?? `reply-${messageId}-${contentHashShort(text)}`, replyTo: messageId });
    if (!m.replies.includes(r.message.id)) {
      await this.deps.journal.append({ t: "replied", at: this.iso(), id: messageId, replyId: r.message.id });
      try {
        this.deps.onReplied?.(this.view(this.get(messageId)!), r.message);
      } catch {
        /* a notification never fails the reply */
      }
    }
    return { reply: r.message, duplicate: r.duplicate };
  }

  /** The receiver reports on a requested action. Separate from delivery and from replies. */
  async actionUpdate(agent: AgentIdentity, messageId: string, state: ActionState, note?: string | undefined, evidence?: string | undefined): Promise<MessageView> {
    const m = this.get(messageId);
    if (!m || m.to.agentId !== agent.agentId) throw new HttpError(404, "not_found", "no message with that id was sent to you");
    if (m.kind !== "request") throw new HttpError(400, "invalid_input", "that message did not request an action; answer it with reply_to_message");
    await this.deps.journal.append({ t: "action", at: this.iso(), id: messageId, state, by: agent.agentId, ...(note ? { note: note.slice(0, 2000) } : {}), ...(evidence ? { evidence: evidence.slice(0, 2000) } : {}) });
    this.deps.notify?.(m.projectId);
    return this.view(this.get(messageId)!);
  }

  /**
   * Withdraws a message its receiver has not read yet. Only its sender (the same principal) or the owner.
   * A message already read cannot be withdrawn: the receiver has it; send a correction instead.
   */
  async cancel(by: Sender, messageId: string, reason?: string | undefined): Promise<MessageView> {
    const m = this.get(messageId);
    if (!m || (by.kind !== "owner" && m.from.id !== by.id)) throw new HttpError(404, "not_found", "no message with that id was sent by you");
    if (m.status === "cancelled") return this.view(m);
    if (m.receivedAt) throw new HttpError(409, "conflict", `${m.to.name} already read it at ${m.receivedAt}; send a correction instead`);
    if (isClosed(m)) throw new HttpError(409, "conflict", `it is already closed (${m.status})`);
    await this.deps.journal.append({ t: "cancelled", at: this.iso(), id: messageId, by: by.id.slice(0, 160), ...(reason ? { reason: reason.slice(0, 300) } : {}) });
    this.waits.delete(messageId);
    this.deps.notify?.(m.projectId);
    return this.view(this.get(messageId)!);
  }

  /** Text for a Stop hook: tells a session at the end of its turn that messages wait, without typing. */
  async turnEndNotice(agent: AgentIdentity, via: "stop" | "session_start" | "prompt" = "stop"): Promise<string | null> {
    const el = await this.eligible(agent);
    if (!el.length || agent.binding.state === "switching") return null;
    await this.deps.journal.append({ t: "notified", at: this.iso(), ids: el.map((m) => m.id).slice(0, 200), agentId: agent.agentId, generation: agent.binding.generation, via });
    return `${summary(el)} Call check_inbox (commander MCP server; if it is listed as deferred, load it with ToolSearch first) to read, then reply_to_message.`;
  }

  /**
   * After a tool call of a busy session (PostToolUse hook): whether to tell it, now, that messages wait,
   * without typing and without ending its turn. By the highest waiting priority: critical at once, high at
   * most every 30 s, normal at most every 3 minutes, low never mid-turn (it waits for the turn's end).
   * `sinceLastMs`: time since this runtime was last told (null: never).
   */
  async midTurnNotice(agent: AgentIdentity, sinceLastMs: number | null): Promise<string | null> {
    if (agent.binding.state === "switching") return null;
    const el = await this.eligible(agent);
    if (!el.length) return null;
    const gap = MID_TURN_GAP[el[0]!.priority];
    if (gap === null || (sinceLastMs !== null && sinceLastMs < gap)) return null;
    await this.deps.journal.append({ t: "notified", at: this.iso(), ids: el.map((m) => m.id).slice(0, 200), agentId: agent.agentId, generation: agent.binding.generation, via: "post_tool" });
    return `${summary(el)} When the step you are in is done (do not abandon your task for it unless a message says so), call check_inbox (commander MCP server; if it is listed as deferred, load it with ToolSearch first) and answer with reply_to_message.`;
  }
}

const AGENT_LIKE = /^ag_[0-9a-f]{16}$/;
const MID_TURN_GAP: Record<Priority, number | null> = { critical: 0, high: 30_000, normal: 3 * 60_000, low: null };

/** "Commander inbox: 2 new messages (1 high) from orch, ChatGPT." No message content. */
function summary(el: MessageState[]): string {
  const n = el.length;
  const urgent = el.filter((m) => m.priority === "critical" || m.priority === "high");
  const from = [...new Set(el.map((m) => m.from.name))].slice(0, 4).join(", ");
  const pri = urgent.length ? ` (${urgent.filter((m) => m.priority === "critical").length ? "critical, " : ""}${urgent.length} urgent)` : "";
  return `Commander inbox: ${n === 1 ? "1 new message" : `${n} new messages`}${pri} from ${from}.`;
}
function contentHashShort(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, "0");
}
