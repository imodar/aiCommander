import { randomBytes } from "node:crypto";
import { nowTimestamp } from "@aicommander/contracts";
import type { FileStore } from "@aicommander/filestore";
import { z } from "zod";
import { HttpError } from "../http/errors";
import { classifyPane, type PaneVerdict } from "../comms/pane";
import type { AgentIdentity, AgentRegistry } from "../comms/identity";
import type { Dispatcher, ProjectControl } from "../comms/dispatcher";
import { type LaunchFlag, parseLaunchArgv, validFlags } from "./tmux";

/*
 * Switching a native Claude Code session (orch, tl, ...) to another of the owner's signed-in accounts,
 * as one operation that survives a Commander crash and never reports success before it is verified:
 *
 *   requested -> preflight (target's own native sign-in, launch profile, transcript, channel prepared)
 *   -> safe point (snapshot of conversation, folder, flags, in-flight work; messages held)
 *   -> old runtime ended (pane parked, confirmed no Claude Code process, its channel token revoked)
 *   -> conversation copied and verified -> target launched (same conversation, same flags, no shell)
 *   -> restoration verified (conversation id, account folder, flags, channel reached) -> committed
 *
 * Each step is written before and after it runs. A failure before the old runtime ends changes
 * nothing. A failure after it leaves a visible, recoverable operation with its options (retry the
 * target, or roll back to the source after copying back what the target added). After a Commander
 * restart an unfinished operation is marked interrupted; nothing is resumed without the owner.
 *
 * Fencing: the old runtime is stopped and its channel token revoked before the new one starts, so the
 * two never act through Commander at the same time. A generation number does not take GitHub or file
 * access away from a process; that is why the stop is confirmed, not assumed.
 */

const FILE = ["settings", "switch-operations.json"];
const STEPS = ["requested", "preflight", "safe_point", "old_stopped", "transferred", "launched", "verified", "committed"] as const;
/** refused: stopped in preflight, nothing changed (a new request can follow). failed: stopped later, needs a recovery choice. */
const Step = z.enum([...STEPS, "refused", "failed", "interrupted", "rolled_back", "abandoned"]);
export type SwitchStep = z.infer<typeof Step>;

const SwitchOp = z.strictObject({
  id: z.string().regex(/^sw_[0-9a-f]{16}$/),
  projectId: z.string().max(80),
  agentId: z.string().max(40),
  agent: z.string().max(64),
  source: z.string().max(40),
  session: z.string().max(64),
  from: z.string().max(60),
  to: z.string().max(60),
  /** idle: refuse unless the session is idle. interrupt: the owner accepts interrupting a running turn. */
  mode: z.enum(["idle", "interrupt"]),
  requestedBy: z.strictObject({ kind: z.string().max(20), id: z.string().max(160), name: z.string().max(120) }),
  approvalId: z.string().max(40).optional(),
  requestedAt: z.string(),
  step: Step,
  /** The last step that completed (what a recovery starts from). */
  reached: z.enum(STEPS),
  history: z.array(z.strictObject({ at: z.string(), step: z.string().max(40), outcome: z.enum(["started", "ok", "failed"]), detail: z.string().max(600) })).max(80),
  snapshot: z
    .strictObject({
      nativeSessionId: z.string().max(40),
      /** The old Claude Code process (confirmed gone before the new one starts). */
      pid: z.int().min(2).optional(),
      path: z.string().max(600),
      flags: z.array(z.tuple([z.string().max(40)]).or(z.tuple([z.string().max(40), z.string().max(2000)]))).max(20),
      pane: z.string().max(40),
      unreadMessages: z.int().min(0),
      openRequests: z.int().min(0),
    })
    .optional(),
  auth: z.strictObject({ loggedIn: z.boolean(), authMethod: z.string().max(40).nullable(), apiProvider: z.string().max(40).nullable(), verdict: z.string().max(300) }).optional(),
  /** Quota is not reported by any supported native command: shown as unknown, never as available. */
  quota: z.literal("unknown"),
  transfer: z.strictObject({ code: z.string().max(4), manifest: z.array(z.string().max(300)).max(50) }).optional(),
  workers: z.array(z.strictObject({ name: z.string().max(120), kind: z.string().max(40), state: z.enum(["surviving", "completed", "interrupted", "unknown"]), evidence: z.string().max(300) })).max(50).optional(),
  failure: z.strictObject({ step: z.string().max(40), reason: z.string().max(600), recovery: z.array(z.enum(["retry", "rollback", "abandon", "accept"])) }).optional(),
  /** Set when the owner accepted a switch whose only missing evidence was the Agent Channel. */
  warning: z.string().max(600).optional(),
  generationBefore: z.int().min(0),
  generationAfter: z.int().min(0).optional(),
  finishedAt: z.string().optional(),
});
export type SwitchOp = z.infer<typeof SwitchOp>;
const OpsFile = z.strictObject({ schemaVersion: z.literal(1), operations: z.array(SwitchOp).max(300) });

/** What the engine needs from the Direct service (tmux steps) and the channel; tests provide stand-ins. */
export interface SwitchRuntime {
  accounts(projectId: string, source: string): Promise<Array<{ config: string; signedIn: boolean }>>;
  authStatus(projectId: string, source: string, name: string, config: string): Promise<{ ok: true; status: Record<string, unknown> } | { ok: false; reason: string }>;
  snapshot(projectId: string, source: string, name: string): Promise<{ sessionId: string; config: string; pid: number; argv: string[] } | null>;
  /** Whether that exact process still runs. */
  alive(projectId: string, source: string, name: string, pid: number): Promise<boolean>;
  pane(projectId: string, source: string, name: string): Promise<{ command: string; lines: string[] | null; dead?: boolean }>;
  park(projectId: string, source: string, name: string): Promise<void>;
  transfer(projectId: string, source: string, name: string, id: string, from: string, to: string): Promise<{ code: string; manifest: string[] }>;
  launch(projectId: string, source: string, name: string, id: string, config: string, flags: LaunchFlag[]): Promise<void>;
  commit(projectId: string, source: string, name: string, id: string, config: string): Promise<void>;
  path(projectId: string, source: string, name: string): string;
  /** Channel: prepare a token in the target account (before the source stops); promote/discard; observe the new runtime's call. */
  channel?: {
    memberOf(agent: AgentIdentity): { id: string } | null;
    prepare(agent: AgentIdentity, path: string, config: string): Promise<{ ok: true } | { ok: false; reason: string }>;
    promote(memberId: string): Promise<void>;
    discard(memberId: string): Promise<void>;
    /** Reinstalls the current token in an account folder (rollback). */
    reinstall(agent: AgentIdentity, path: string, config: string): Promise<{ ok: true } | { ok: false; reason: string }>;
    lastCall(memberId: string): { at: number; pending: boolean } | null;
    /** A refused call with one of this session's replaced tokens (a stale channel setting), if any. */
    lastStaleCall?(memberId: string): number | null;
    /**
     * Claude Code's own health check of the channel under the target account, in the session's folder:
     * whether it connected, and whose token is stored there.
     */
    check?(agent: AgentIdentity, config: string): Promise<{ connected: boolean | null; owner: "this-session" | "replaced" | "other" | "unknown" | "none"; line: string | null }>;
  };
  /** Independent workers that do not depend on this runtime (for example the GLM lane), for the report. */
  independentWorkers?(projectId: string): Promise<Array<{ name: string; kind: string; evidence: string }>>;
}

export interface SwitchDeps {
  files: FileStore;
  agents: AgentRegistry;
  dispatcher: Dispatcher;
  runtime: SwitchRuntime;
  paused(): boolean;
  control(projectId: string): ProjectControl;
  audit?(op: SwitchOp, detail: string): void;
  /** authMethod values that prove the account folder's own sign-in (AICOMMANDER_SWITCH_AUTH_METHODS). */
  acceptedAuthMethods?: string[] | (() => string[]);
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  verifyTimeoutMs?: number;
}

const DEFAULT_AUTH_METHODS = ["claude.ai", "oauth"];
/** Claude Code asking for a sign-in after the launch: the account did not carry over. */
const LOGIN = /Select login method|Paste code here|Log in|Login|sign in|Sign in|authenticat|OAuth/;

export class SwitchEngine {
  private ops: SwitchOp[] = [];
  private readonly running = new Map<string, Promise<void>>();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  private constructor(private readonly deps: SwitchDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? Date.now;
  }

  /** Loads the operations; one that was mid-way when Commander stopped is marked interrupted (never resumed by itself). */
  static async load(deps: SwitchDeps): Promise<SwitchEngine> {
    const e = new SwitchEngine(deps);
    e.ops = (await deps.files.readJson(FILE, OpsFile).catch(() => null))?.operations ?? [];
    let changed = false;
    for (const op of e.ops) {
      if (e.terminal(op) || op.step === "interrupted" || op.step === "failed") continue;
      op.step = "interrupted";
      op.history.push({ at: nowTimestamp(), step: "interrupted", outcome: "failed", detail: `Commander stopped during "${op.reached}" → next step; the outcome of that step is not known` });
      op.failure = { step: op.reached, reason: "Commander stopped before this switch finished. Nothing was resumed automatically.", recovery: e.recoveryFor(op) };
      changed = true;
    }
    if (changed) await e.save();
    return e;
  }

  list(projectId?: string): SwitchOp[] {
    return this.ops.filter((o) => !projectId || o.projectId === projectId).slice(-50);
  }

  get(id: string): SwitchOp | null {
    return this.ops.find((o) => o.id === id) ?? null;
  }

  private terminal(op: SwitchOp): boolean {
    return op.step === "committed" || op.step === "rolled_back" || op.step === "abandoned" || op.step === "refused";
  }

  /** The stop of the old runtime has begun (its first action is recorded before it runs): from here the session may have changed. */
  private pastStop(op: SwitchOp): boolean {
    return STEPS.indexOf(op.reached) >= STEPS.indexOf("old_stopped") || op.history.some((h) => h.step === "old_stopped");
  }

  /** Before the stop began nothing changed: retry or abandon. After it: retry the target or roll back. */
  private recoveryFor(op: SwitchOp): Array<"retry" | "rollback" | "abandon"> {
    return this.pastStop(op) ? ["retry", "rollback"] : ["retry", "abandon"];
  }

  private async save(): Promise<void> {
    await this.deps.files.mutex.run("settings:switch-operations", async () => {
      // Bounded: every unfinished operation, and the most recent finished ones.
      const open = this.ops.filter((o) => !this.terminal(o));
      const done = this.ops.filter((o) => this.terminal(o)).slice(-(300 - open.length));
      const keep = this.ops.filter((o) => open.includes(o) || done.includes(o));
      await this.deps.files.writeJson(FILE, OpsFile, OpsFile.parse({ schemaVersion: 1, operations: keep }));
      this.ops = keep;
    });
  }

  private async mark(op: SwitchOp, step: SwitchStep, outcome: "started" | "ok" | "failed", detail: string): Promise<void> {
    op.history.push({ at: nowTimestamp(), step, outcome, detail: detail.slice(0, 600) });
    if (outcome === "ok" && (STEPS as readonly string[]).includes(step)) op.reached = step as (typeof STEPS)[number];
    if (outcome !== "started") op.step = outcome === "ok" ? step : "failed";
    await this.save();
    this.deps.audit?.(op, `${step} ${outcome}: ${detail}`.slice(0, 300));
  }

  private async fail(op: SwitchOp, step: string, reason: string, extra: Array<"accept"> = []): Promise<void> {
    op.failure = { step, reason: reason.slice(0, 600), recovery: [...this.recoveryFor(op), ...extra] };
    await this.mark(op, step as SwitchStep, "failed", reason);
    if (this.pastStop(op)) return;
    // Before the stop began nothing changed: the session is released again.
    await this.release(op, "switch refused; the session was not changed");
    if (STEPS.indexOf(op.reached) < STEPS.indexOf("safe_point")) {
      op.step = "refused";
      op.failure.recovery = [];
      op.finishedAt = nowTimestamp();
      await this.save();
    }
  }

  private async release(op: SwitchOp, evidence: string): Promise<void> {
    const a = this.deps.agents.get(op.agentId);
    if (a?.binding.state === "switching") await this.deps.agents.rebind(op.agentId, { state: "active", evidence }, false);
    const m = a && this.deps.runtime.channel?.memberOf(a);
    if (m && !this.pastStop(op)) await this.deps.runtime.channel!.discard(m.id).catch(() => undefined);
  }

  /**
   * Starts a switch. Returns as soon as it is recorded; follow it with get(). One switch per agent at a time.
   */
  async request(input: { agent: AgentIdentity; to: string; mode?: "idle" | "interrupt"; by: SwitchOp["requestedBy"]; approvalId?: string }): Promise<SwitchOp> {
    const a = input.agent;
    if (a.origin !== "native") throw new HttpError(409, "conflict", "only sessions Commander did not start (orch, tl, ...) switch this way; a Commander-started session picks its account when started");
    if (this.deps.paused()) throw new HttpError(423, "unavailable", "AI actions are paused (Backup & Recovery).", true);
    if (this.deps.control(a.projectId) === "stop") throw new HttpError(423, "unavailable", "the project is under STOP");
    if (!/^\.claude[A-Za-z0-9._-]{0,40}$/.test(input.to)) throw new HttpError(400, "invalid_input", "invalid account folder");
    // One switch per agent until it is finished (a refused one is finished: it changed nothing).
    const busy = this.ops.find((o) => o.agentId === a.agentId && !this.terminal(o));
    if (busy) throw new HttpError(409, "conflict", `a switch of ${a.name} is already ${busy.step === "interrupted" || busy.step === "failed" ? "waiting for recovery" : "running"} (${busy.id})`);
    const from = a.binding.account ?? ".claude";
    if (from === input.to) throw new HttpError(409, "conflict", `${a.name} already uses ${input.to}`);
    const op: SwitchOp = {
      id: `sw_${randomBytes(8).toString("hex")}`,
      projectId: a.projectId,
      agentId: a.agentId,
      agent: a.name,
      source: a.source,
      session: a.session,
      from,
      to: input.to,
      mode: input.mode ?? "idle",
      requestedBy: input.by,
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      requestedAt: nowTimestamp(),
      step: "requested",
      reached: "requested",
      history: [{ at: nowTimestamp(), step: "requested", outcome: "ok", detail: `${from} -> ${input.to} by ${input.by.name}` }],
      quota: "unknown",
      generationBefore: a.binding.generation,
    };
    this.ops.push(op);
    await this.save();
    this.start(op, () => this.forward(op));
    return op;
  }

  private start(op: SwitchOp, fn: () => Promise<void>): void {
    const run = fn().catch(async (e) => {
      if (op.step !== "failed") await this.fail(op, op.step, e instanceof Error ? e.message : String(e)).catch(() => undefined);
    });
    this.running.set(op.id, run);
    void run.finally(() => this.running.delete(op.id));
  }

  /** Waits for the background run of an operation (tests, and the route's optional wait). */
  async settle(id: string): Promise<SwitchOp | null> {
    await this.running.get(id);
    return this.get(id);
  }

  /**
   * What the session's terminal shows. An unrecognised screen is read again a few times first: Claude
   * Code briefly covers its input box (a notice, a redraw), and one reading should not decide.
   */
  private pane = async (op: SwitchOp): Promise<PaneVerdict> => {
    let v: PaneVerdict = { cls: "unknown", reason: "not read" };
    for (let i = 0; i < 4; i++) {
      v = classifyPane(await this.deps.runtime.pane(op.projectId, op.source, op.session).catch(() => ({ command: "", lines: null })));
      if (v.cls !== "unknown") return v;
      if (i < 3) await this.sleep(1200);
    }
    return v;
  };

  private async forward(op: SwitchOp): Promise<void> {
    const rt = this.deps.runtime;
    const agent = () => this.deps.agents.get(op.agentId)!;
    const P = [op.projectId, op.source, op.session] as const;

    // ---- preflight: nothing is changed yet ----
    await this.mark(op, "preflight", "started", "checking the target account and the session");
    const accounts = await rt.accounts(op.projectId, op.source);
    if (!accounts.some((x) => x.config === op.to)) return this.fail(op, "preflight", `${op.to} is not an account folder of that user`);
    const auth = await rt.authStatus(...P, op.to);
    if (!auth.ok) return this.fail(op, "preflight", `the target account's sign-in could not be checked: ${auth.reason}`);
    const st = auth.status;
    const method = typeof st.authMethod === "string" ? st.authMethod : null;
    const provider = typeof st.apiProvider === "string" ? st.apiProvider : null;
    const am = this.deps.acceptedAuthMethods;
    const accepted = (typeof am === "function" ? am() : am) ?? DEFAULT_AUTH_METHODS;
    const authOk = st.loggedIn === true && provider === "firstParty" && method !== null && accepted.includes(method);
    op.auth = {
      loggedIn: st.loggedIn === true,
      authMethod: method,
      apiProvider: provider,
      verdict: authOk
        ? DEFAULT_AUTH_METHODS.includes(method!)
          ? "signed in with this account folder's own login"
          : `signed in through "${method}", accepted only because AICOMMANDER_SWITCH_AUTH_METHODS allows it (not verified as this folder's own login)`
        : st.loggedIn !== true
          ? "not signed in"
          : `signed in through "${method ?? "?"}"${provider && provider !== "firstParty" ? ` with provider ${provider}` : ""}, which is not this account folder's own login (inherited environment or another route)`,
    };
    if (!authOk) return this.fail(op, "preflight", `target account check failed: ${op.auth.verdict}. Sign the account in with its own login (claude auth login in that folder).`);

    const snap = await rt.snapshot(...P);
    const path = rt.path(...P);
    let id = agent().binding.nativeSessionId;
    let flags: LaunchFlag[] = [];
    if (snap) {
      // The running process is the truth about its account. Commander's record of it can lag behind (the
      // account was changed in the session itself, or a restart picked another one): follow the process.
      if (snap.config !== op.from) {
        if (snap.config === op.to) {
          await this.deps.agents.rebind(op.agentId, { account: snap.config, evidence: `switch ${op.id}: the session already runs under ${snap.config}` }, false);
          return this.fail(op, "preflight", `${op.agent} already runs under ${op.to}; nothing to switch`);
        }
        const recorded = op.from;
        op.from = snap.config;
        await this.deps.agents.rebind(op.agentId, { account: snap.config, evidence: `switch ${op.id}: the running process uses ${snap.config}` }, false);
        op.history.push({ at: nowTimestamp(), step: "preflight", outcome: "started", detail: `Commander had ${recorded} on record, the running process uses ${snap.config}: switching from ${snap.config}` });
      }
      id = snap.sessionId;
      const parsed = parseLaunchArgv(snap.argv);
      if ("unknown" in parsed) return this.fail(op, "preflight", `the session's launch settings cannot be carried over exactly (${parsed.unknown.join(", ")}). Nothing was changed.`);
      flags = parsed.flags;
    } else {
      // A tmux session that runs while no Claude Code process is found in any of its panes is not
      // "stopped": it may be one Commander cannot see. Never start a second runtime next to it.
      const here = await rt.pane(...P).catch(() => ({ command: "", lines: null, dead: false }));
      if (!here.dead) return this.fail(op, "preflight", "the session runs, but no Claude Code process was identified in it; nothing was changed");
      const prior = this.ops.filter((o) => o.agentId === op.agentId && o.step === "committed" && o.snapshot).at(-1);
      flags = (prior?.snapshot?.flags as LaunchFlag[] | undefined) ?? [];
    }
    if (!id) return this.fail(op, "preflight", "Commander does not know this session's conversation yet (it is read while the session runs)");
    if (!validFlags(flags)) return this.fail(op, "preflight", "the launch settings are not allowed");
    const v = snap ? await this.pane(op) : null;
    if (v && op.mode === "idle" && v.cls !== "claude-idle") return this.fail(op, "preflight", `the session is not idle (${v.reason}). Wait until it is, or switch with interruption.`);
    if (v && (v.cls === "claude-permission" || v.cls === "claude-dialog")) return this.fail(op, "preflight", `the session waits on a prompt (${v.reason}); answer it first`);
    // The conversation must exist and must not have diverged in the target: checked by a first copy.
    const pre = await rt.transfer(...P, id, op.from, op.to);
    if (pre.code === "3") return this.fail(op, "preflight", `the conversation ${id} has no transcript in ${op.from}; nothing was changed`);
    if (pre.code === "4") return this.fail(op, "preflight", `${op.to} already holds a different continuation of this conversation; nothing was overwritten`);
    if (pre.code !== "0") return this.fail(op, "preflight", `copying the conversation failed (code ${pre.code}): ${pre.manifest.join("; ").slice(0, 300)}`);
    const member = rt.channel?.memberOf(agent()) ?? null;
    if (member) {
      const prep = await rt.channel!.prepare(agent(), path, op.to);
      if (!prep.ok) return this.fail(op, "preflight", `the Agent Channel could not be set up in ${op.to}: ${prep.reason}. The session was not changed.`);
    }
    await this.mark(op, "preflight", "ok", `${op.auth.verdict}; quota: unknown (no supported native report); transcript found; ${flags.length} launch flag(s) kept${member ? "; channel prepared in the target" : ""}`);

    // ---- safe point: hold messages, record the work in flight ----
    await this.deps.agents.rebind(op.agentId, { state: "switching", evidence: `switch ${op.id}` }, false);
    const open = this.deps.dispatcher.list({ agentId: op.agentId, open: true });
    op.snapshot = { nativeSessionId: id, ...(snap ? { pid: snap.pid } : {}), path, flags: flags as NonNullable<SwitchOp["snapshot"]>["flags"], pane: v?.cls ?? "stopped", unreadMessages: this.deps.dispatcher.pendingCount(op.agentId), openRequests: open.filter((m) => m.kind === "request" && m.actionState !== "done").length };
    await this.mark(op, "safe_point", "ok", `messages held; ${op.snapshot.unreadMessages} unread, ${op.snapshot.openRequests} open request(s); terminal: ${op.snapshot.pane}`);
    await this.cutover(op, id, flags);
  }

  /** From the safe point on: stop, copy, launch, verify, commit. Also the "retry" recovery. */
  private async cutover(op: SwitchOp, id: string, flags: LaunchFlag[]): Promise<void> {
    const rt = this.deps.runtime;
    const P = [op.projectId, op.source, op.session] as const;
    const agent = () => this.deps.agents.get(op.agentId)!;
    const member = rt.channel?.memberOf(agent()) ?? null;

    if (STEPS.indexOf(op.reached) < STEPS.indexOf("old_stopped")) {
      await this.mark(op, "old_stopped", "started", "ending the old runtime");
      if (op.snapshot?.pid || (await rt.snapshot(...P))) await rt.park(...P);
      // Gone means: no Claude Code in any pane of the session AND the recorded process itself has exited.
      const pid = op.snapshot?.pid;
      let gone = false;
      for (let i = 0; i < 20 && !gone; i++) {
        gone = (await rt.snapshot(...P)) === null && !(pid && (await rt.alive(...P, pid)));
        if (!gone) await this.sleep(500);
      }
      if (!gone) return this.fail(op, "old_stopped", "the old Claude Code process is still running after the stop; the switch stops here so two runtimes never act at once");
      // From here on only the new runtime's token works: the old one is fenced out of Commander.
      if (member) await rt.channel!.promote(member.id);
      const fenced = await this.deps.agents.rebind(op.agentId, { state: "switching", evidence: `old runtime of generation ${op.generationBefore} stopped (switch ${op.id})` }, true);
      op.generationAfter = fenced.binding.generation;
      await this.mark(op, "old_stopped", "ok", "no Claude Code process runs in the pane; the old channel token is revoked");
    }

    if (STEPS.indexOf(op.reached) < STEPS.indexOf("transferred")) {
      const x = await rt.transfer(...P, id, op.from, op.to);
      op.transfer = { code: x.code, manifest: x.manifest };
      if (x.code !== "0") return this.fail(op, "transferred", x.code === "4" ? "the target holds a different continuation of this conversation" : x.code === "3" ? "the transcript is missing" : `copying the final conversation failed (code ${x.code})`);
      await this.mark(op, "transferred", "ok", x.manifest.join("; ").slice(0, 300));
    }

    // Only a channel call made after the launch counts as the new runtime's (the old token was revoked at
    // the stop). A retry after the launch keeps the launch's own time: the runtime connected back then.
    const launchedEntry = op.history.filter((h) => h.step === "launched" && h.outcome === "ok").at(-1);
    let launchedAt = STEPS.indexOf(op.reached) >= STEPS.indexOf("launched") && launchedEntry ? Date.parse(launchedEntry.at) - 1000 : this.now();
    let checked: Awaited<ReturnType<NonNullable<NonNullable<SwitchRuntime["channel"]>["check"]>>> | null = null;
    if (STEPS.indexOf(op.reached) >= STEPS.indexOf("launched") && member) {
      const call = rt.channel!.lastCall(member.id);
      // First ask Claude Code itself whether the channel works under the target account: no restart then.
      if (!(call && call.at >= launchedAt) && rt.channel!.check) checked = await rt.channel!.check(this.deps.agents.get(op.agentId)!, op.to).catch(() => null);
      if (!(call && call.at >= launchedAt) && !(checked?.connected === true && checked.owner === "this-session")) {
        // A retry with no sign that the new runtime ever reached the channel (an idle session does not call
        // again by itself; a Commander restart lost the call from its start): start it once more, on the
        // same account and conversation, so it connects now. Not while it is working.
        const now = await this.pane(op);
        if (now.cls === "claude-busy") return this.fail(op, "verified", "the new runtime has not reached the Agent Channel yet and is working now; retry when it is idle (it is then started again once so it connects)");
        // The account folder's channel setting is missing or not this session's: set it again first.
        if (checked && checked.owner !== "this-session") {
          const re = await rt.channel!.reinstall(this.deps.agents.get(op.agentId)!, op.snapshot!.path, op.to);
          if (!re.ok) return this.fail(op, "verified", `the Agent Channel could not be set again in ${op.to}: ${re.reason}`);
          await this.mark(op, "launched", "started", `the Agent Channel setting in ${op.to} was ${checked.owner === "none" ? "missing" : "not this session's"}: set again`);
        }
        await this.mark(op, "launched", "started", "its channel connection was not seen: starting it again on the same account and conversation so it connects");
        launchedAt = this.now();
        await rt.launch(...P, id, op.to, flags);
        await this.mark(op, "launched", "ok", `claude --resume ${id} in ${op.to} started again with ${flags.length} kept flag(s); no shell after it`);
      }
    }
    if (STEPS.indexOf(op.reached) < STEPS.indexOf("launched")) {
      await rt.launch(...P, id, op.to, flags);
      await this.mark(op, "launched", "ok", `claude --resume ${id} in ${op.to} with ${flags.length} kept flag(s); no shell after it`);
    }

    // ---- verify: conversation, account folder, flags, terminal, channel ----
    const deadline = this.now() + (this.deps.verifyTimeoutMs ?? 90_000);
    let why = "not checked yet";
    let onlyChannel = false;
    const waitFrom = this.now();
    for (;;) {
      onlyChannel = false;
      const s = await rt.snapshot(...P).catch(() => null);
      const v = await this.pane(op);
      const call = member ? rt.channel!.lastCall(member.id) : null;
      if (!s) why = "no Claude Code process runs in the pane";
      else if (s.sessionId !== id) why = `a different conversation runs (${s.sessionId})`;
      else if (s.config !== op.to) why = `it runs under ${s.config}, not ${op.to}`;
      else if (JSON.stringify(("flags" in parseLaunchArgv(s.argv) ? (parseLaunchArgv(s.argv) as { flags: LaunchFlag[] }).flags : null)) !== JSON.stringify(flags)) why = "its launch settings differ from the approved ones";
      // The screen only fails the check when Claude Code is not what runs there, or it asks to sign in.
      // Another view (its agents list, a resumed summary) is Claude Code running: the process evidence above decides.
      else if (v.cls === "shell" || v.cls === "dead" || (v.cls === "claude-dialog" && LOGIN.test(v.screen ?? ""))) why = `its terminal shows: ${v.reason}`;
      else if (member && !(call && call.at >= launchedAt) && checked?.connected === true && checked.owner === "this-session") {
        // Claude Code's own check from the target account folder connected with this session's token.
        why = "";
        break;
      } else if (member && !(call && call.at >= launchedAt)) {
        onlyChannel = true;
        // No call seen after a while: ask Claude Code itself, under the target account, whether its channel
        // setting connects and whose token it holds (once).
        if (!checked && rt.channel!.check && this.now() - waitFrom > Math.min(15_000, (this.deps.verifyTimeoutMs ?? 90_000) / 3)) {
          checked = await rt.channel!.check(this.deps.agents.get(op.agentId)!, op.to).catch(() => ({ connected: null, owner: "none" as const, line: null }));
          if (checked.connected === true && checked.owner === "this-session") continue;
        }
        const stale = rt.channel!.lastStaleCall?.(member.id) ?? null;
        why = checked && checked.owner !== "this-session"
          ? checked.owner === "replaced"
            ? `the Agent Channel setting in ${op.to} holds this session's old token (retry sets it again)`
            : checked.owner === "other"
              ? `the Agent Channel setting in ${op.to} holds another session's token`
              : checked.owner === "unknown"
                ? `the Agent Channel setting in ${op.to} holds a token Commander does not know (retry sets it again)`
                : `there is no Agent Channel setting in ${op.to} for this folder (retry sets it again)`
          : checked && checked.connected === false
            ? `Claude Code's own check of the Agent Channel under ${op.to} failed: ${checked.line ?? "no answer"}`
            : stale !== null && stale >= launchedAt
            ? `the new runtime called the Agent Channel with an old token: the channel setting in ${op.to} is stale (retry sets it again)`
            : `the new runtime never called the Agent Channel: under ${op.to} Claude Code did not connect to it. Type /mcp in the session to see why (the account's organization may block custom MCP servers, or the server waits for approval)`;
      }
      else {
        why = "";
        break;
      }
      if (this.now() > deadline) return this.fail(op, "verified", `restoration not verified: ${why}`, onlyChannel ? ["accept"] : []);
      await this.sleep(1000);
    }
    const seen = await this.pane(op);
    await this.mark(op, "verified", "ok", `conversation ${id} runs under ${op.to} with the approved flags${member ? (checked?.connected ? "; Claude Code's own check connected to the Agent Channel with this session's token" : "; the Agent Channel answered the new runtime") : ""}${seen.cls === "claude-idle" || seen.cls === "claude-busy" ? "" : `; its screen shows another view (${seen.cls})`}`);

    // ---- reconcile and commit ----
    const workers: NonNullable<SwitchOp["workers"]> = [];
    const subagents = Number(/subagents (\d+)/.exec((op.transfer?.manifest ?? []).join("\n"))?.[1] ?? 0);
    if (subagents) {
      const idle = op.snapshot?.pane === "claude-idle" || op.snapshot?.pane === "stopped";
      workers.push({ name: `${subagents} subagent transcript(s) of ${op.agent}`, kind: "claude-subagent", state: idle ? "completed" : "unknown", evidence: idle ? "the session was idle at the safe point, so none was running; their transcripts were copied" : "the switch interrupted a running turn: a copied transcript is not a live worker; check each one before resuming its work" });
    }
    for (const w of (await rt.independentWorkers?.(op.projectId).catch(() => [])) ?? []) workers.push({ ...w, state: "surviving" });
    op.workers = workers;
    await rt.commit(...P, id, op.to);
    await this.deps.agents.rebind(op.agentId, { state: "active", account: op.to, nativeSessionId: id, verifiedAt: nowTimestamp(), evidence: `switch ${op.id} verified` }, false);
    op.finishedAt = nowTimestamp();
    delete op.failure;
    await this.mark(op, "committed", "ok", `switched; ${op.snapshot?.unreadMessages ?? 0} held message(s) are delivered now${op.mode === "interrupt" && op.snapshot?.pane === "claude-busy" ? "; the interrupted turn must be checked before its work continues" : ""}`);
    void this.deps.dispatcher.kick(op.agentId);
  }

  /** The owner's choice for a failed or interrupted switch. */
  async recover(id: string, action: "retry" | "rollback" | "abandon" | "accept", by: string): Promise<SwitchOp> {
    const op = this.get(id);
    if (!op) throw new HttpError(404, "not_found", "no such switch");
    if (this.running.has(id)) throw new HttpError(409, "conflict", "that switch is still running");
    if (op.step !== "failed" && op.step !== "interrupted") throw new HttpError(409, "conflict", `that switch is ${op.step}`);
    const other = this.ops.find((o) => o.id !== op.id && o.agentId === op.agentId && !this.terminal(o));
    if (other) throw new HttpError(409, "conflict", `another switch of ${op.agent} is not finished (${other.id})`);
    const allowed = op.failure?.recovery ?? this.recoveryFor(op);
    if (!allowed.includes(action)) throw new HttpError(409, "conflict", `possible now: ${allowed.join(", ")}`);
    if (this.deps.paused()) throw new HttpError(423, "unavailable", "AI actions are paused (Backup & Recovery).", true);
    await this.mark(op, op.reached, "started", `recovery "${action}" by ${by}`);
    if (action === "retry" || action === "rollback") {
      // Running again: no longer "failed", so the owner's screen follows it instead of offering the buttons again.
      op.step = op.reached;
      delete op.failure;
      await this.save();
    }
    if (action === "accept") {
      // The owner's decision: everything was verified except the Agent Channel. Commit, and say so.
      const id = op.snapshot!.nativeSessionId;
      await this.deps.runtime.commit(op.projectId, op.source, op.session, id, op.to);
      await this.deps.agents.rebind(op.agentId, { state: "active", account: op.to, nativeSessionId: id, verifiedAt: nowTimestamp(), evidence: `switch ${op.id} accepted without the Agent Channel` }, false);
      op.warning = `Accepted by ${by} without the Agent Channel: the session runs ${id} under ${op.to}, but it does not reach Commander's channel, so messages cannot be delivered to it until that is fixed.`.slice(0, 600);
      op.step = "committed";
      op.reached = "committed";
      op.finishedAt = nowTimestamp();
      await this.mark(op, "committed", "ok", "accepted by the owner without the Agent Channel");
      void this.deps.dispatcher.kick(op.agentId);
      return op;
    }
    if (action === "abandon") {
      await this.release(op, `switch ${op.id} abandoned before the session changed`);
      op.step = "abandoned";
      op.finishedAt = nowTimestamp();
      await this.save();
      return op;
    }
    if (action === "retry") {
      if (STEPS.indexOf(op.reached) < STEPS.indexOf("safe_point")) {
        op.reached = "requested";
        this.start(op, () => this.forward(op));
      } else this.start(op, () => this.cutover(op, op.snapshot!.nativeSessionId, op.snapshot!.flags as LaunchFlag[]));
      return op;
    }
    this.start(op, () => this.rollback(op));
    return op;
  }

  /**
   * Back to the source account: whatever the target runtime added to the conversation is copied back
   * first (it continued the same transcript), then the source runs it again and is verified the same way.
   */
  private async rollback(op: SwitchOp): Promise<void> {
    const rt = this.deps.runtime;
    const P = [op.projectId, op.source, op.session] as const;
    const id = op.snapshot!.nativeSessionId;
    const flags = op.snapshot!.flags as LaunchFlag[];
    if (await rt.snapshot(...P)) await rt.park(...P);
    for (let i = 0; i < 20 && (await rt.snapshot(...P)); i++) await this.sleep(500);
    if (await rt.snapshot(...P)) return this.fail(op, "rolled_back", "the target runtime did not stop");
    // The target may have run (and written turns) as soon as its launch began: copy back whenever the
    // conversation was transferred. The copy refuses a diverged file and accepts identical or longer ones.
    if (STEPS.indexOf(op.reached) >= STEPS.indexOf("transferred")) {
      const back = await rt.transfer(...P, id, op.to, op.from);
      if (back.code !== "0" && back.code !== "3") return this.fail(op, "rolled_back", `copying the target's part of the conversation back failed (code ${back.code}); both copies are kept`);
    }
    const agent = this.deps.agents.get(op.agentId)!;
    if (rt.channel?.memberOf(agent)) {
      const re = await rt.channel.reinstall(agent, op.snapshot!.path, op.from);
      if (!re.ok) await this.mark(op, "rolled_back", "started", `channel could not be reinstalled in ${op.from}: ${re.reason}`);
    }
    await rt.launch(...P, id, op.from, flags);
    const deadline = this.now() + (this.deps.verifyTimeoutMs ?? 90_000);
    for (;;) {
      const s = await rt.snapshot(...P).catch(() => null);
      if (s && s.sessionId === id && s.config === op.from) break;
      if (this.now() > deadline) return this.fail(op, "rolled_back", "the source runtime did not come back with the conversation");
      await this.sleep(1000);
    }
    await rt.commit(...P, id, op.from);
    await this.deps.agents.rebind(op.agentId, { state: "active", account: op.from, nativeSessionId: id, verifiedAt: nowTimestamp(), evidence: `switch ${op.id} rolled back` }, true);
    op.finishedAt = nowTimestamp();
    delete op.failure;
    op.step = "rolled_back";
    op.history.push({ at: nowTimestamp(), step: "rolled_back", outcome: "ok", detail: `back on ${op.from}; the conversation includes what the target added` });
    await this.save();
    void this.deps.dispatcher.kick(op.agentId);
  }
}
