import type { ActorRef, ProjectId } from "@aicommander/contracts";
import type { AppContext } from "../app";
import type { ChannelService, MemberView } from "../channel/service";
import type { DirectService, LiveSession } from "../direct/service";

/*
 * Setup work that used to run as a side effect of the project screen's GET /live: connecting Claude
 * Code sessions found in the project's sources to the Agent Channel, and moving their auto-memory into
 * Commander. It now runs only in two places:
 *   - the observer loop, when the owner enabled automatic connection (AICOMMANDER_DIRECT_AUTOCONNECT,
 *     on by default) and AI actions are not paused;
 *   - the owner's explicit POST /api/direct/projects/:pid/channel/reconcile.
 * GET /live only reads the state kept here (connecting, failed with a reason, ...) through `assess`.
 * What each step does is unchanged: nothing is typed into a session; a hidden tmux window runs
 * `claude mcp add` (or the auto-memory commands) as the session's own user.
 */

/** How a session on the project screen is connected to the agent channel. */
export type ChannelState =
  /** memory: where the session's memory lives ("commander" once its own auto-memory is off in its folder). */
  | { state: "connected"; name: string; restartNeeded: boolean; memory: "commander" | "pending" | "failed"; memoryReason?: string }
  | { state: "connecting" }
  | { state: "at-next-start" }
  /** button: one Connect button can fix it (it shows the command); false: it cannot be connected from here. */
  | { state: "manual"; reason: string; button: boolean };

/** display: what GET /live shows. auto: the observer loop. owner: the owner asked (retries a recent failure now). */
export type ReconcileMode = "display" | "auto" | "owner";

type Todo = { kind: "connect"; url: string } | { kind: "memory"; member: MemberView };

export interface ReconcileResult {
  source: string;
  session: string;
  step: "connect" | "memory";
  outcome: "done" | "failed" | "busy";
  reason?: string;
}

export interface ReconcilerDeps {
  ctx: Pick<AppContext, "steering" | "security">;
  direct: Pick<DirectService, "installChannel" | "readAutoMemory" | "disableAutoMemory" | "nativeConfig" | "paused">;
  channel: Pick<ChannelService, "list" | "connect" | "disconnect" | "markMemoryOff" | "heldElsewhere">;
  channelUrls: string[];
  /** The owner's switch for automatic connection (AICOMMANDER_DIRECT_AUTOCONNECT). */
  autoConnect: boolean;
  /** Whether the observer loop runs (AICOMMANDER_OBSERVE_SECONDS > 0): without it nothing connects by itself. */
  loopActive: () => boolean;
  now?: () => number;
}

const RETRY_MS = 10 * 60_000;

export class ChannelReconciler {
  /** Sessions being connected now, or that could not be connected (and why), by project/source/session. */
  private readonly connecting = new Map<string, { at: number; reason?: string }>();
  private readonly localUrl: string | null;
  private readonly publicUrl: string | null;
  private readonly now: () => number;

  constructor(private readonly deps: ReconcilerDeps) {
    this.localUrl = deps.channelUrls[0] ?? null;
    this.publicUrl = deps.channelUrls.find((u) => /^https:\/\//.test(u)) ?? null;
    this.now = deps.now ?? Date.now;
  }

  get autoConnect(): boolean {
    return this.deps.autoConnect;
  }

  /**
   * Each session's channel state and the step that would fix it. Read-only: it never starts anything,
   * so GET /live can call it on every poll.
   */
  assess(pid: string, sessions: LiveSession[], mode: ReconcileMode = "display"): Array<{ session: LiveSession; channel: ChannelState; todo: Todo | null }> {
    const members = this.deps.channel.list(pid);
    const now = this.now();
    const paused = this.deps.direct.paused();
    // A recent failure is shown (and not retried by the loop) for a while; the owner's request retries it now.
    const recent = (c: { at: number; reason?: string } | undefined) => !!c && (!c.reason || (mode !== "owner" && now - c.at < RETRY_MS));
    return sessions.map((s) => {
      const key = `${pid}|${s.source}|${s.name}`;
      const m = members.find((x) => x.source === s.source && x.session === s.name);
      if (m) {
        // Its folder stops using Claude Code's own auto-memory once: the project memory is in Commander.
        let memory: "commander" | "pending" | "failed" = m.memoryOffAt || s.sourceKind === "commander" ? "commander" : "pending";
        let memoryReason: string | undefined;
        const mc = this.connecting.get(`${key}|memory`);
        if (memory === "pending" && mc?.reason) {
          memory = "failed";
          memoryReason = mc.reason;
        }
        const todo: Todo | null = memory !== "commander" && s.running && s.claude && s.path && !paused && !recent(mc) ? { kind: "memory", member: m } : null;
        const changedAt = [m.createdAt, m.memoryOffAt ?? ""].sort().at(-1)!;
        // Started again from Commander (respawn keeps the tmux session's own creation time).
        const startedAt = [s.createdAt ?? "", s.native?.startedAt ?? ""].sort().at(-1)!;
        const channel: ChannelState = { state: "connected", name: m.name, restartNeeded: s.running && s.sourceKind !== "commander" && !!startedAt && changedAt > startedAt, memory, ...(memoryReason ? { memoryReason } : {}) };
        return { session: s, channel, todo };
      }
      const manual = (reason: string, button: boolean) => ({ session: s, channel: { state: "manual", reason, button } as ChannelState, todo: null });
      if (s.sourceKind === "commander") return { session: s, channel: { state: "at-next-start" } as ChannelState, todo: null };
      if (!s.running) return manual("It is not running. Start it and it connects by itself.", false);
      if (s.name.startsWith("signin-")) return manual("Signs a Claude account in. When it shows Claude Code's prompt, the account is ready: type /exit.", false);
      if (!s.claude) return manual("Not a Claude Code session.", false);
      const c = this.connecting.get(key);
      // Local scope is per folder: of sessions sharing one folder, only one can hold the token there.
      const group = sessions.filter((o) => o.source === s.source && o.path === s.path && o.claude);
      const holder = group.find((o) => members.some((x) => x.source === o.source && x.session === o.name)) ?? group.find((o) => o.name === "orch") ?? [...group].sort((a, b) => a.name.localeCompare(b.name))[0];
      const shared = holder && holder !== s ? holder : undefined;
      const url = s.sourceKind === "docker" ? this.publicUrl : this.localUrl;
      if (c && !c.reason) return { session: s, channel: { state: "connecting" } as ChannelState, todo: null };
      if (c?.reason && recent(c)) return manual(c.reason, true);
      if (mode !== "owner" && !this.deps.autoConnect) return manual("Automatic connection is off on this server.", true);
      if (mode === "display" && !this.deps.loopActive()) return manual("Automatic connection runs in Commander's observer loop, which is off on this server (AICOMMANDER_OBSERVE_SECONDS=0). Connect connects it now.", true);
      if (this.deps.channel.heldElsewhere(pid, s.source, s.name)) return manual("It is connected to another project's agent channel. Connect moves it to this project.", true);
      if (shared) return manual(`It runs in the same folder as ${shared.name}, which holds the channel there. Start it in its own folder (a worktree) and it connects by itself.`, false);
      if (!url) return manual("This server has no public https address for the container to reach (AICOMMANDER_ALLOWED_ORIGINS).", true);
      if (paused) return manual("AI actions are paused.", false);
      // Nothing has started yet: the next reconcile (observer loop or the owner's request) connects it.
      return { session: s, channel: { state: "connecting" } as ChannelState, todo: { kind: "connect", url } };
    });
  }

  /**
   * Runs the steps `assess` found for this project's sessions and waits for them. The caller checks the
   * owner's switches first (auto: automatic connection on and AI actions not paused); a step already
   * running elsewhere is reported "busy", never started twice.
   */
  async reconcile(pid: ProjectId, sessions: LiveSession[], who: { actor: ActorRef; ip?: string }, mode: "auto" | "owner"): Promise<ReconcileResult[]> {
    if (this.deps.direct.paused()) return [];
    const steps = this.assess(pid, sessions, mode).filter((r) => r.todo);
    return Promise.all(
      steps.map(async ({ session: s, todo }): Promise<ReconcileResult> => {
        if (todo!.kind === "memory") return this.memory(pid, s, todo!.member, who);
        const r = await this.connect(pid, s, todo!.url, who);
        if (r.outcome !== "done") return r;
        // Connected now: its folder's auto-memory moves into Commander in the same pass.
        const m = this.deps.channel.list(pid).find((x) => x.source === s.source && x.session === s.name);
        if (m && !m.memoryOffAt && s.sourceKind !== "commander" && s.running && s.claude && s.path) await this.memory(pid, s, m, who);
        return r;
      }),
    );
  }

  private async connect(pid: ProjectId, s: LiveSession, url: string, who: { actor: ActorRef; ip?: string }): Promise<ReconcileResult> {
    const key = `${pid}|${s.source}|${s.name}`;
    const base = { source: s.source, session: s.name, step: "connect" as const };
    if (this.connecting.get(key) && !this.connecting.get(key)!.reason) return { ...base, outcome: "busy" };
    this.connecting.set(key, { at: this.now() });
    try {
      const taken = new Set(this.deps.channel.list(pid).map((x) => x.name));
      const name = !taken.has(s.name) ? s.name : `${s.name}-${s.source}`.slice(0, 40);
      const r = await this.deps.channel.connect({ projectId: pid, name, source: s.source, session: s.name });
      const done = await this.deps.direct.installChannel(s.source, s.name, s.path, url, r.token, this.deps.direct.nativeConfig(pid, s.source, s.name));
      if (!done.ok) {
        await this.deps.channel.disconnect(r.member.id).catch(() => {});
        const reason = `Could not connect it by itself: ${done.reason}`;
        this.connecting.set(key, { at: this.now(), reason });
        return { ...base, outcome: "failed", reason };
      }
      this.connecting.delete(key);
      await this.deps.ctx.security
        .record({ type: "direct.channel_connected", outcome: "succeeded", actor: who.actor, ...(who.ip ? { ip: who.ip } : {}), projectId: pid, detail: `${name} = ${s.source}/${s.name} (automatic)` })
        .catch(() => {});
      return { ...base, outcome: "done" };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      this.connecting.set(key, { at: this.now(), reason });
      return { ...base, outcome: "failed", reason };
    }
  }

  private async memory(pid: ProjectId, s: LiveSession, m: MemberView, who: { actor: ActorRef; ip?: string }): Promise<ReconcileResult> {
    const mk = `${pid}|${s.source}|${s.name}|memory`;
    const base = { source: s.source, session: s.name, step: "memory" as const };
    if (this.connecting.get(mk) && !this.connecting.get(mk)!.reason) return { ...base, outcome: "busy" };
    this.connecting.set(mk, { at: this.now() });
    try {
      // First keep what it remembered so far in Commander, then turn its own auto-memory off.
      const got = await this.deps.direct.readAutoMemory(s.source, s.name, s.path);
      let done: { ok: true } | { ok: false; reason: string };
      if (!got.ok) done = { ok: false, reason: got.reason };
      else {
        if (got.text?.trim()) {
          const doc = await this.deps.ctx.steering.importAgentMemory(pid, m.name, got.text, "Commander (automatic)");
          await this.deps.ctx.security
            .record({ type: "steering.changed", outcome: "succeeded", actor: who.actor, ...(who.ip ? { ip: who.ip } : {}), projectId: pid, detail: `${m.name}: its Claude Code memory (${got.text.length} chars) copied into steering document ${doc}` })
            .catch(() => {});
        }
        done = await this.deps.direct.disableAutoMemory(s.source, s.name, s.path);
      }
      if (!done.ok) {
        this.connecting.set(mk, { at: this.now(), reason: done.reason });
        return { ...base, outcome: "failed", reason: done.reason };
      }
      await this.deps.channel.markMemoryOff(m.id);
      this.connecting.delete(mk);
      await this.deps.ctx.security
        .record({ type: "direct.channel_connected", outcome: "succeeded", actor: who.actor, ...(who.ip ? { ip: who.ip } : {}), projectId: pid, detail: `${m.name}: Claude Code auto-memory off in ${s.path}/.claude/settings.local.json (memory lives in Commander)`.slice(0, 500) })
        .catch(() => {});
      return { ...base, outcome: "done" };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      this.connecting.set(mk, { at: this.now(), reason });
      return { ...base, outcome: "failed", reason };
    }
  }
}
