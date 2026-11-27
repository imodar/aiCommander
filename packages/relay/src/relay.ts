import { type ActorRef, type CorrelationId, type EventOf, type Message, MAX_INLINE_TEXT_BYTES, newId, type ProjectId, type SessionId } from "@aicommander/contracts";
import { createHash } from "node:crypto";
import { type CommanderStore, isStoreError } from "@aicommander/filestore";
import type { Advisor, ConversationTurn, Orchestrator, OrchestratorResult, RunWorkspace, SubagentDefinition } from "./adapters";

/** What one orchestrator hop has started, so a failure can finalize it. */
interface Hop {
  instructionId?: Message["id"];
  operationId?: OperationId;
  completed?: boolean;
  finalized?: boolean;
}

const redactError = (m: string) => m.replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]").slice(0, 300);

/**
 * Owner -> OpenAI advisor -> Claude orchestrator -> advisor -> owner.
 *
 * Every hop is a persisted message in the platform session, linked by one
 * correlation id per owner request:
 *
 *   owner    chat         owner -> advisor          persisted -> dispatched -> delivered|failed
 *   advisor  instruction  advisor -> orchestrator   persisted -> dispatched -> delivered|failed
 *   claude   chat         orchestrator -> advisor   (reply, persisted)
 *   advisor  chat         advisor -> owner          (final answer, persisted)
 *   service  system       -> owner                  (blocked / failed / not configured notices)
 *
 * Side-effect rule: a message is marked `dispatched` (durably) *before* the
 * external call. After a crash, anything still `persisted` was never sent and
 * anything `dispatched` has an unknown effect; `reconcile()` marks both
 * `unknown` and never re-sends automatically.
 */

type OperationId = EventOf<"operation.intent">["payload"]["operationId"];

export const ACTORS = {
  advisor: { kind: "agent", id: "openai:advisor", displayName: "Advisor" },
  // A Claude Code session started by Commander itself, not any orchestrator that was already running.
  orchestrator: { kind: "agent", id: "claude-code:orchestrator", displayName: "Claude Code (local session)" },
  relay: { kind: "service", id: "service:relay", displayName: "Commander relay" },
} as const satisfies Record<string, ActorRef>;

export interface RelayOptions {
  /** Most recent conversation turns given to the advisor. */
  historyTurns?: number;
  /** Wall-clock limit for one owner request, all hops included. */
  requestTimeoutMs?: number;
  /** The project's own agents (from its files), offered to the orchestrator for delegation. */
  projectAgents?: (projectId: ProjectId) => Promise<Record<string, SubagentDefinition>>;
  /**
   * Where the project's code lives and what the orchestrator may do there. `key` identifies the
   * location: when it changes, the orchestrator starts a fresh native session (with a brief).
   * null = the adapter's configured default folder.
   */
  workspaceFor?: (projectId: ProjectId) => Promise<{ workspace: RunWorkspace; key: string } | null>;
  /** The project's steering files kept in Commander: context for the agents, and its memory. */
  steering?: {
    /** `text` goes in front of an agent's turn; `fingerprint` changes when the shared files change. */
    contextFor(projectId: ProjectId): Promise<{ text: string; fingerprint: string | null }>;
    /** Keeps one short fact in the project memory. Resolves false when it was not stored. */
    remember(projectId: ProjectId, note: string, by: string): Promise<boolean>;
  };
  /**
   * The project's member accounts. `briefFor` is told to the orchestrator before its request (empty =
   * no members); the outcomes it carries (`reportIds`) are marked heard with `markReported` only once
   * the orchestrator really answered with it. `fromOrchestrator` takes the tasks its answer assigned
   * and returns the answer without them.
   */
  tasks?: {
    briefFor(projectId: ProjectId): Promise<{ text: string; reportIds: string[] }>;
    markReported(projectId: ProjectId, ids: string[]): Promise<void>;
    fromOrchestrator(projectId: ProjectId, sessionId: SessionId, correlationId: CorrelationId, text: string): Promise<{ text: string }>;
  };
}

export type RelayOutcome =
  | { status: "answered"; correlationId: CorrelationId; ownerMessage: Message; answer: Message; orchestratorCalls: number }
  | { status: "blocked" | "failed"; correlationId: CorrelationId; ownerMessage: Message; notice: Message; reason: string };

export class RelayBusyError extends Error {
  constructor() {
    super("a request is already running in this session");
    this.name = "RelayBusyError";
  }
}

const textBytes = (s: string) => new TextEncoder().encode(s).byteLength;

/** Fit text into one inline message, marking any cut. */
export function fitInline(text: string, limit = MAX_INLINE_TEXT_BYTES - 64): string {
  if (textBytes(text) <= limit) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (textBytes(text.slice(0, mid)) <= limit - 40) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, lo)}\n[truncated by Commander]`;
}

/** Advisor = the advisor answers alone. Collaboration = the owner asked for the advisor and the orchestrator to work together. */
export type RelayMode = "advisor" | "collaboration";
const ADVISOR_ONLY_NOTE = "Not sent. The owner chose Advisor mode for this message, so Commander did not contact the orchestrator. Answer on your own; if the orchestrator is needed, tell the owner to send the request in Collaboration mode.";

/** Which role is working in a session right now. */
export type RelayPhase = "advisor" | "orchestrator";

const RUNTIME_REF = { advisor: "runtime.advisor", orchestrator: "runtime.orchestrator" } as const;
/** Fingerprint of the steering context an agent last received, and of the work location a hop ran in. */
const STEERING_REF = "steering";
const WORKSPACE_REF = "workspace";
const TOKEN = /^[\x21-\x7e]{1,200}$/;
const EXISTING_SESSION_NOTE = "Commander, the owner's control center, is continuing your existing session in this folder. Requests now come from the owner's advisor through Commander.";
/** Work-location key of a project without its own location (the adapter's configured folder). */
const DEFAULT_WORKSPACE = "default";
const BRIEF_MESSAGES = 10;
const BRIEF_ITEM_CHARS = 400;
const BRIEF_TOTAL_CHARS = 3000;

/** Snapshot one adapter for an exchange, with a provider/model label when the adapter can switch. */
async function snapshot<T extends Advisor | Orchestrator>(a: T): Promise<{ adapter: T; label: string }> {
  try {
    if (a.choose) return (await a.choose()) as { adapter: T; label: string };
  } catch {
    /* fall through to the adapter itself */
  }
  const adapter = ((await a.resolve?.().catch(() => undefined)) ?? a) as T;
  return { adapter, label: `${adapter.runtime}/${adapter.status().model ?? "default"}`.replace(/[^\x21-\x7e]/g, "_").slice(0, 200) };
}

/** Project agents the orchestrator delegated to in this run, as message refs (`agent:<name>`). */
const delegated = (res: OrchestratorResult): Message["resourceRefs"] =>
  [...new Set(res.toolUses.filter((t) => t.startsWith("Task:")).map((t) => t.slice(5)))]
    .filter((n) => /^[\x21-\x7e]{1,200}$/.test(n))
    .slice(0, 16)
    .map((id) => ({ system: "agent", id }));

const refLabel = (m: Message, system: string) => m.resourceRefs.find((r) => r.system === system)?.id;

export class Relay {
  private readonly running = new Map<SessionId, AbortController>();
  private readonly phase = new Map<SessionId, RelayPhase>();
  /** Tail of the queue of runs per continued existing session (`<project>:<session id>`). */
  private readonly existingSessionRuns = new Map<string, Promise<void>>();
  private readonly historyTurns: number;
  private readonly requestTimeoutMs: number;
  private readonly projectAgents: RelayOptions["projectAgents"];
  private readonly workspaceFor: RelayOptions["workspaceFor"];
  private readonly steering: RelayOptions["steering"];
  private readonly tasks: RelayOptions["tasks"];

  constructor(
    private readonly store: CommanderStore,
    private readonly advisor: Advisor,
    private readonly orchestrator: Orchestrator,
    opts: RelayOptions = {},
  ) {
    this.historyTurns = opts.historyTurns ?? 40;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 20 * 60_000;
    this.projectAgents = opts.projectAgents;
    this.workspaceFor = opts.workspaceFor;
    this.steering = opts.steering;
    this.tasks = opts.tasks;
  }

  status() {
    return { advisor: this.advisor.status(), orchestrator: this.orchestrator.status() };
  }

  isRunning(sessionId: SessionId): boolean {
    return this.running.has(sessionId);
  }

  /** The role working in this session right now (advisor thinking, or an orchestrator hop), or null. */
  activeRole(sessionId: SessionId): RelayPhase | null {
    return this.running.has(sessionId) ? (this.phase.get(sessionId) ?? "advisor") : null;
  }

  /** Stop the in-flight request for a session. Recorded outcomes stay as they are. */
  cancel(sessionId: SessionId): boolean {
    const ac = this.running.get(sessionId);
    ac?.abort();
    return !!ac;
  }

  /**
   * Persist the owner's message, then run the relay. Resolves when the whole
   * exchange has been recorded. The owner message is acknowledged (durable)
   * before any provider is contacted.
   */
  /**
   * Persists the owner's message, then runs the advisor (and any orchestrator hops) to completion.
   * `hooks.onAccepted` fires once the owner's message is durably stored, before any provider call,
   * so an HTTP handler can answer the client without waiting for the whole exchange.
   */
  async submit(projectId: ProjectId, sessionId: SessionId, owner: ActorRef, text: string, clientMessageId?: Message["id"], hooks: { onAccepted?: (m: Message, duplicate: boolean) => void; mode?: RelayMode } = {}): Promise<RelayOutcome> {
    const mode: RelayMode = hooks.mode ?? "collaboration";
    if (this.running.has(sessionId)) throw new RelayBusyError();
    const ac = new AbortController();
    this.running.set(sessionId, ac);
    this.phase.set(sessionId, "advisor");
    const timer = setTimeout(() => ac.abort(), this.requestTimeoutMs);
    try {
      // A retry with the client's id must hash identically, so reuse the stored correlation id.
      const prior = clientMessageId ? (await this.store.listMessages(projectId, sessionId)).find((m) => m.id === clientMessageId) : undefined;
      const correlationId = prior?.correlationId ?? newId("correlation");
      const { message: ownerMessage, duplicate } = await this.store.appendMessage(projectId, sessionId, {
        ...(clientMessageId ? { id: clientMessageId } : {}),
        sender: owner,
        recipients: mode === "collaboration" ? [ACTORS.advisor, ACTORS.orchestrator] : [ACTORS.advisor],
        kind: "chat",
        content: { type: "text", text },
        correlationId,
      });
      hooks.onAccepted?.(ownerMessage, duplicate);
      if (duplicate) {
        // Retry of an already-accepted message: never run it twice.
        return this.blocked(projectId, sessionId, ownerMessage, ownerMessage.correlationId ?? correlationId, "This message was already received; it was not sent again.", false);
      }
      return await this.run(projectId, sessionId, ownerMessage, correlationId, ac.signal, mode);
    } finally {
      clearTimeout(timer);
      this.running.delete(sessionId);
      this.phase.delete(sessionId);
    }
  }

  private async run(projectId: ProjectId, sessionId: SessionId, ownerMessage: Message, correlationId: CorrelationId, signal: AbortSignal, mode: RelayMode): Promise<RelayOutcome> {
    // The owner may switch runtimes in Agent Studio: take one snapshot per exchange so it never mixes them.
    const { adapter: advisor, label: advisorLabel } = await snapshot(this.advisor);
    const { adapter: orchestrator, label: orchestratorLabel } = await snapshot(this.orchestrator);
    const gate = await this.dispatchGate(projectId, sessionId);
    if (gate) {
      return this.blocked(projectId, sessionId, ownerMessage, correlationId, gate);
    }
    const advisorStatus = advisor.status();
    if (advisorStatus.state !== "ready") {
      return this.blocked(projectId, sessionId, ownerMessage, correlationId, `Advisor is not connected (${advisorStatus.reason ?? advisorStatus.state}). Nothing was sent.`);
    }

    const history = await this.history(projectId, sessionId);
    // Tell the advisor (and the log) when the owner switched its provider or model since its last answer.
    const prevAdvisor = (await this.store.listMessages(projectId, sessionId)).filter((m) => m.sender.id === ACTORS.advisor.id && m.kind === "chat").map((m) => refLabel(m, RUNTIME_REF.advisor)).filter((l): l is string => !!l).at(-1);
    if (prevAdvisor && prevAdvisor !== advisorLabel) {
      await this.notice(projectId, sessionId, correlationId, `The advisor now runs on ${advisorLabel} (it was ${prevAdvisor}).`, [{ system: RUNTIME_REF.advisor, id: advisorLabel }]);
      const last = history.at(-1);
      if (last?.role === "user") last.text = `[Commander note: you now run on ${advisorLabel}; earlier answers in this conversation came from ${prevAdvisor}. Continue from the conversation as recorded.]\n\n${last.text}`;
    }
    const advisorBinding = await this.activeBinding(projectId, sessionId, advisor.runtime);
    // The project's steering files (kept in Commander) go to the advisor when its native thread is
    // new or the files changed since its last answer; otherwise it already has them.
    const steer = await this.steeringContext(projectId);
    if (steer.fingerprint) {
      const seen = (await this.store.listMessages(projectId, sessionId)).filter((m) => m.sender.id === ACTORS.advisor.id && m.kind === "chat").map((m) => refLabel(m, STEERING_REF)).at(-1);
      const last = history.at(-1);
      if (last?.role === "user" && (!advisorBinding || seen !== steer.fingerprint)) last.text = `${steer.text}${last.text}`;
    }
    const ownerText = ownerMessage.content.type === "text" ? ownerMessage.content.text : "";
    const advisorOp = await this.authorize(projectId, sessionId, "relay.advisor_respond", ownerMessage.id, ownerText);
    if ("refused" in advisorOp) return this.blocked(projectId, sessionId, ownerMessage, correlationId, advisorOp.refused);
    await this.store.setDeliveryState(projectId, sessionId, ownerMessage.id, "dispatched", ACTORS.relay);

    let result: Awaited<ReturnType<Advisor["respond"]>>;
    try {
      result = await advisor.respond({
        history,
        resumeNativeSessionId: advisorBinding?.nativeSessionId,
        signal,
        mayContinue: () => this.dispatchGate(projectId, sessionId),
        // Advisor mode: the advisor answers alone. Only Collaboration (the owner's explicit choice) lets it involve the orchestrator.
        askOrchestrator: (question) =>
          mode === "collaboration"
            ? this.askOrchestrator(orchestrator, orchestratorLabel, projectId, sessionId, correlationId, question, signal)
            : Promise.resolve(ADVISOR_ONLY_NOTE),
      });
    } catch (e) {
      // An advisor must never leave the owner's message stuck in "dispatched".
      result = { ok: false, text: "", error: `advisor failed: ${e instanceof Error ? e.message.slice(0, 300) : "unknown error"}`, orchestratorCalls: 0 };
    }

    await this.complete(projectId, advisorOp.operationId, result.ok ? "succeeded" : "failed", result.error);
    if (result.nativeSessionId && result.nativeSessionId !== advisorBinding?.nativeSessionId) {
      await this.bind(projectId, sessionId, advisor.runtime, result.nativeSessionId);
    }

    if (!result.ok) {
      await this.store.setDeliveryState(projectId, sessionId, ownerMessage.id, "failed", ACTORS.relay, result.error?.slice(0, 900));
      const notice = await this.notice(projectId, sessionId, correlationId, `The advisor did not answer: ${result.error ?? "unknown error"}`);
      return { status: "failed", correlationId, ownerMessage, notice, reason: result.error ?? "unknown error" };
    }

    const answer = await this.appendResult(projectId, sessionId, {
      sender: ACTORS.advisor,
      recipients: [ownerMessage.sender],
      kind: "chat",
      content: { type: "text", text: fitInline(result.text) },
      correlationId,
      resourceRefs: [{ system: RUNTIME_REF.advisor, id: advisorLabel }, ...(steer.fingerprint ? [{ system: STEERING_REF, id: steer.fingerprint }] : [])],
    });
    await this.keepNotes(projectId, sessionId, correlationId, result.memoryNotes);
    await this.store.setDeliveryState(projectId, sessionId, ownerMessage.id, "delivered", ACTORS.relay);
    return { status: "answered", correlationId, ownerMessage, answer, orchestratorCalls: result.orchestratorCalls };
  }

  /** Executes one `ask_orchestrator` call; never throws, always resolves with text for the advisor. */
  private async askOrchestrator(orchestrator: Orchestrator, label: string, projectId: ProjectId, sessionId: SessionId, correlationId: CorrelationId, rawQuestion: string, signal: AbortSignal): Promise<string> {
    const hop: Hop = {};
    try {
      return await this.askOrchestratorUnsafe(orchestrator, label, projectId, sessionId, correlationId, rawQuestion, signal, hop);
    } catch (e) {
      const why = isStoreError(e) && e.code === "CONFLICT" ? `not sent: ${e.message}` : `failed: ${e instanceof Error ? redactError(e.message) : "unknown error"}`;
      // Never leave the instruction "dispatched" or its operation pending: finalize whatever was started.
      if (hop.operationId && !hop.completed) await this.complete(projectId, hop.operationId, "failed", why).catch(() => undefined);
      if (hop.instructionId && !hop.finalized) {
        await this.store.setDeliveryState(projectId, sessionId, hop.instructionId, "failed", ACTORS.relay, why.slice(0, 900)).catch(() => undefined);
      }
      return `The orchestrator request ${why}.`;
    }
  }

  private async askOrchestratorUnsafe(orchestrator: Orchestrator, label: string, projectId: ProjectId, sessionId: SessionId, correlationId: CorrelationId, rawQuestion: string, signal: AbortSignal, hop: Hop): Promise<string> {
    // A fresh native session (first hop, or the owner switched provider) starts with a brief from
    // the session's durable log; a model switch is announced. Exactly what is stored is what is dispatched.
    // The project's own work location (a folder here or its server). A location that cannot be
    // resolved is an error: the request must never run in some other project's folder instead.
    let place: { workspace: RunWorkspace; key: string } | null = null;
    let placeError: string | null = null;
    try {
      place = (await this.workspaceFor?.(projectId)) ?? null;
    } catch (e) {
      placeError = `The project's work location cannot be used (${e instanceof Error ? redactError(e.message).slice(0, 300) : "unknown error"}); the request was not sent.`;
    }
    const steer = await this.steeringContext(projectId);
    const ctx = await this.orchestratorContext(projectId, sessionId, orchestrator.runtime, label, place?.key ?? DEFAULT_WORKSPACE, steer, !!place?.workspace.existingSession);
    // Context never pushes the request itself out of the message.
    const limit = MAX_INLINE_TEXT_BYTES - 64;
    // The project's member accounts and the task outcomes the orchestrator has not heard yet.
    const brief = (await this.tasks?.briefFor(projectId).catch(() => null)) ?? { text: "", reportIds: [] };
    const teamText = brief.text && textBytes(brief.text) <= limit / 4 ? `${brief.text}\n\n` : "";
    const prefix = textBytes(ctx.prefix + teamText) <= limit / 2 ? ctx.prefix + teamText : textBytes(ctx.prefix) <= limit / 2 ? ctx.prefix : "";
    const reportedIds = teamText && prefix.endsWith(teamText) ? brief.reportIds : [];
    const question = prefix + fitInline(rawQuestion, limit - textBytes(prefix));
    const { message: instruction } = await this.store.appendMessage(projectId, sessionId, {
      sender: ACTORS.advisor,
      recipients: [ACTORS.orchestrator],
      kind: "instruction",
      content: { type: "text", text: question },
      correlationId,
      resourceRefs: [
        { system: RUNTIME_REF.orchestrator, id: label },
        ...(place && TOKEN.test(place.key) ? [{ system: WORKSPACE_REF, id: place.key }] : []),
        ...(steer.fingerprint && prefix ? [{ system: STEERING_REF, id: ctx.steeringSent ? steer.fingerprint : (ctx.steeringSeen ?? steer.fingerprint) }] : []),
      ],
    });
    hop.instructionId = instruction.id;
    if (placeError) {
      await this.store.setDeliveryState(projectId, sessionId, instruction.id, "failed", ACTORS.relay, placeError.slice(0, 900));
      return placeError;
    }

    const orchStatus = orchestrator.status();
    if (orchStatus.state !== "ready") {
      const why = `Claude orchestrator is not connected (${orchStatus.reason ?? orchStatus.state}); the request was not sent.`;
      await this.store.setDeliveryState(projectId, sessionId, instruction.id, "failed", ACTORS.relay, why);
      return why;
    }

    // The owner may have paused the project or session while the advisor was thinking.
    const gate = await this.dispatchGate(projectId, sessionId);
    if (gate) {
      await this.store.setDeliveryState(projectId, sessionId, instruction.id, "failed", ACTORS.relay, gate);
      return `${gate} The orchestrator request was not sent.`;
    }
    if (signal.aborted) {
      await this.store.setDeliveryState(projectId, sessionId, instruction.id, "failed", ACTORS.relay, "cancelled before dispatch");
      return "The request was cancelled; the orchestrator was not contacted.";
    }

    // A native session is only continued in the place it was created.
    const binding = ctx.resume ? await this.activeBinding(projectId, sessionId, orchestrator.runtime) : undefined;

    // Authorize and record the intent atomically under the store's session lock (refused if the
    // project or session was paused or archived meanwhile), durably, before the side effect.
    const op = await this.authorize(projectId, sessionId, "relay.orchestrator_run", instruction.id, question);
    if ("refused" in op) {
      await this.store.setDeliveryState(projectId, sessionId, instruction.id, "failed", ACTORS.relay, op.refused.slice(0, 900));
      return `${op.refused} The orchestrator request was not sent.`;
    }
    hop.operationId = op.operationId;
    await this.store.setDeliveryState(projectId, sessionId, instruction.id, "dispatched", ACTORS.relay);
    const agents = (await this.projectAgents?.(projectId).catch(() => undefined)) ?? {};
    let res: OrchestratorResult;
    this.phase.set(sessionId, "orchestrator");
    // One CLI transcript, one writer: every conversation of a project that continues the same existing
    // session takes its turn, so two requests never append to it at once.
    const release = place?.workspace.existingSession ? await this.existingSessionTurn(`${projectId}:${place.workspace.existingSession.sessionId}`) : undefined;
    try {
      res = await orchestrator.run({ prompt: question, resumeNativeSessionId: binding?.nativeSessionId, signal, ...(place ? { workspace: place.workspace } : {}), ...(Object.keys(agents).length ? { agents } : {}) });
    } catch (e) {
      // An adapter that throws (for example while preparing its config dir) is a failed run, not a stuck one.
      res = { ok: false, text: "", nativeSessionId: null, error: `orchestrator failed: ${e instanceof Error ? redactError(e.message) : "unknown error"}`, toolUses: [] };
    } finally {
      release?.();
      if (this.running.has(sessionId)) this.phase.set(sessionId, "advisor");
    }
    await this.complete(projectId, op.operationId, res.ok ? "succeeded" : "failed", res.error);
    hop.completed = true;

    if (res.nativeSessionId && res.nativeSessionId !== binding?.nativeSessionId) {
      await this.bind(projectId, sessionId, orchestrator.runtime, res.nativeSessionId);
    }
    // Say so once, in the conversation: this is the project's own existing session, not a new one.
    if (res.ok && res.continuedExisting) {
      const id = res.nativeSessionId && TOKEN.test(res.nativeSessionId) ? ` ${res.nativeSessionId.slice(0, 8)}` : "";
      await this.notice(projectId, sessionId, correlationId, `The orchestrator continued the existing Claude Code session${id} in this project's work location. No new session was started.`).catch(() => undefined);
    }

    if (!res.ok) {
      const why = res.error ?? "unknown error";
      await this.store.setDeliveryState(projectId, sessionId, instruction.id, "failed", ACTORS.orchestrator, why.slice(0, 900));
      hop.finalized = true;
      if (res.text) await this.reply(projectId, sessionId, correlationId, res.text, delegated(res));
      return `The orchestrator request failed: ${why}${res.text ? `\nPartial output:\n${res.text}` : ""}`;
    }
    // The outcomes in its brief were heard.
    if (reportedIds.length) await this.tasks?.markReported(projectId, reportedIds).catch(() => undefined);
    // Tasks the orchestrator assigned to member accounts: Commander creates and runs them.
    let text = res.text;
    if (this.tasks && text.includes("<commander-tasks>")) {
      try {
        text = (await this.tasks.fromOrchestrator(projectId, sessionId, correlationId, text)).text;
      } catch (e) {
        text = `${text}\n\n[Commander could not take the assigned tasks: ${e instanceof Error ? redactError(e.message).slice(0, 200) : "unknown error"}]`;
      }
    }
    await this.reply(projectId, sessionId, correlationId, text || "(no text)", delegated(res));
    await this.store.setDeliveryState(projectId, sessionId, instruction.id, "delivered", ACTORS.orchestrator, `turns=${res.numTurns ?? "?"} tools=${res.toolUses.length}`);
    return text || "(the orchestrator returned no text)";
  }

  /**
   * Records a provider's output. If the session was archived or closed while the provider worked,
   * conversation writes are refused; the output is then kept as a correlated status message,
   * which the store accepts as a late result, so nothing is lost.
   */
  private async appendResult(projectId: ProjectId, sessionId: SessionId, input: Parameters<CommanderStore["appendMessage"]>[2]): Promise<Message> {
    try {
      return (await this.store.appendMessage(projectId, sessionId, input)).message;
    } catch (e) {
      if (!isStoreError(e) || e.code !== "CONFLICT" || !input.correlationId) throw e;
      return (await this.store.appendMessage(projectId, sessionId, { ...input, kind: "status" })).message;
    }
  }

  /** Waits for the previous run on the same existing session, then returns the function that lets the next one in. */
  private async existingSessionTurn(key: string): Promise<() => void> {
    const before = this.existingSessionRuns.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = before.then(() => mine);
    this.existingSessionRuns.set(key, tail);
    await before;
    return () => {
      release();
      if (this.existingSessionRuns.get(key) === tail) this.existingSessionRuns.delete(key);
    };
  }

  /** Atomic dispatch authorization: one operation intent per hop, keyed by the hop's message id. */
  private async authorize(projectId: ProjectId, sessionId: SessionId, action: string, key: string, payload: string): Promise<{ operationId: OperationId } | { refused: string }> {
    try {
      const payloadHash = createHash("sha256").update(payload).digest("hex");
      const { operation, existing } = await this.store.beginOperation(projectId, { action, payloadHash, idempotencyKey: key, sessionId }, ACTORS.relay);
      if (existing) return { refused: "This request was already dispatched once; it is not sent again." };
      return { operationId: operation.intent.payload.operationId };
    } catch (e) {
      if (isStoreError(e) && e.code === "CONFLICT") return { refused: `Not dispatched: ${e.message}.` };
      throw e;
    }
  }

  private async complete(projectId: ProjectId, operationId: OperationId, outcome: "succeeded" | "failed", detail?: string) {
    await this.store.completeOperation(projectId, operationId, outcome, ACTORS.relay, detail?.slice(0, 500));
  }

  /** Returns why nothing may be dispatched now, or null. Checked before every external call. */
  private async dispatchGate(projectId: ProjectId, sessionId: SessionId): Promise<string | null> {
    // One snapshot under the store's project and session locks, so a pause between two reads
    // cannot let another provider turn through.
    const refusal = await this.store.dispatchRefusal(projectId, sessionId);
    if (refusal === null) return null;
    const project = await this.store.getProject(projectId);
    if (project?.status !== "active") return `Project is ${project?.status ?? "missing"}: messages are kept, but nothing is dispatched until it is resumed.`;
    const session = await this.store.getSession(projectId, sessionId);
    if (session?.status !== "open") return `Session is ${session?.status ?? "missing"}: messages are kept, but nothing is dispatched until it is reopened.`;
    return `Not dispatched: ${refusal}.`;
  }

  private async activeBinding(projectId: ProjectId, sessionId: SessionId, runtime: string) {
    const session = await this.store.getSession(projectId, sessionId);
    return session?.runtimeBindings.filter((b) => b.runtime === runtime && b.state === "active").at(-1);
  }

  private bind(projectId: ProjectId, sessionId: SessionId, runtime: string, nativeSessionId: string) {
    return this.store.bindRuntime(projectId, sessionId, { runtime, nativeSessionId, boundAt: new Date().toISOString(), state: "active" }, ACTORS.relay);
  }

  private reply(projectId: ProjectId, sessionId: SessionId, correlationId: CorrelationId, text: string, resourceRefs: Message["resourceRefs"] = []) {
    return this.appendResult(projectId, sessionId, {
      sender: ACTORS.orchestrator,
      recipients: [ACTORS.advisor],
      kind: "chat",
      content: { type: "text", text: fitInline(text) },
      correlationId,
      resourceRefs,
    });
  }

  private async notice(projectId: ProjectId, sessionId: SessionId, correlationId: CorrelationId, text: string, resourceRefs: Message["resourceRefs"] = []): Promise<Message> {
    const { message } = await this.store.appendMessage(projectId, sessionId, {
      sender: ACTORS.relay,
      recipients: [],
      kind: "system",
      content: { type: "text", text: fitInline(text) },
      correlationId,
      resourceRefs,
    });
    return message;
  }

  /**
   * Text placed before an orchestrator instruction, and whether its native session may continue:
   * - no usable native session (first hop, another provider or account, or the project's work
   *   location changed) but the session has history: a brief of the recent conversation, so a
   *   new orchestrator loses nothing;
   * - the project's steering files, when the session is new or they changed since it last got them;
   * - same native session but the model changed since the last instruction: a one-line note.
   */
  private async orchestratorContext(
    projectId: ProjectId,
    sessionId: SessionId,
    runtime: string,
    label: string,
    workspaceKey: string,
    steer: { text: string; fingerprint: string | null },
    continuesExisting = false,
  ): Promise<{ prefix: string; resume: boolean; steeringSent: boolean; steeringSeen: string | undefined }> {
    const msgs = await this.store.listMessages(projectId, sessionId);
    const instructions = msgs.filter((m) => m.kind === "instruction" && m.recipients.some((r) => r.id === ACTORS.orchestrator.id));
    const prev = instructions.map((m) => refLabel(m, RUNTIME_REF.orchestrator)).filter((l): l is string => !!l).at(-1);
    const changed = prev && prev !== label ? `You now run on ${label}; earlier orchestrator work in this session ran on ${prev}.` : "";
    const last = instructions.at(-1);
    const moved = !!last && (refLabel(last, WORKSPACE_REF) ?? DEFAULT_WORKSPACE) !== workspaceKey;
    const binding = moved ? undefined : await this.activeBinding(projectId, sessionId, runtime);
    const steeringSeen = binding ? instructions.map((m) => refLabel(m, STEERING_REF)).filter((l): l is string => !!l).at(-1) : undefined;
    const steeringSent = !!steer.fingerprint && steeringSeen !== steer.fingerprint;
    const steering = steeringSent ? steer.text : "";
    const who = (m: Message) => (m.sender.kind === "owner" ? "Owner" : m.sender.id === ACTORS.advisor.id ? "Advisor" : m.sender.id === ACTORS.orchestrator.id ? "Orchestrator" : null);
    const chat = msgs.filter((m) => m.kind === "chat" && m.content.type === "text" && who(m));
    const base = { resume: !!binding, steeringSent, steeringSeen };
    // The current owner message is the advisor's concern; the brief is only worth it with earlier history.
    if (!binding && chat.length > 1) {
      const lines: string[] = [];
      let total = 0;
      for (const m of chat.slice(-BRIEF_MESSAGES).reverse()) {
        const t = (m.content.type === "text" ? m.content.text : "").replace(/\s+/g, " ").trim();
        const line = `- ${who(m)}: ${t.length > BRIEF_ITEM_CHARS ? `${t.slice(0, BRIEF_ITEM_CHARS)}…` : t}`;
        if (total + line.length > BRIEF_TOTAL_CHARS) break;
        lines.unshift(line);
        total += line.length;
      }
      const why = [changed, moved ? "The project's work location changed since the earlier orchestrator work in this session." : ""].filter(Boolean).join(" ");
      return { ...base, prefix: `${steering}[Commander context: ${continuesExisting ? EXISTING_SESSION_NOTE : "you are starting a new session inside an ongoing Commander conversation."}${why ? ` ${why}` : ""} Recent messages from its durable log, oldest first:]\n${lines.join("\n")}\n[End of context. The advisor's request follows.]\n\n` };
    }
    // The owner's own session, picked up by Commander for the first time in this conversation: tell it who is asking.
    const joined = !binding && continuesExisting ? `[Commander context: ${EXISTING_SESSION_NOTE}]\n\n` : "";
    return { ...base, prefix: `${steering}${joined}${changed ? `[Commander note: ${changed}]\n\n` : ""}` };
  }

  /** The project's shared steering files; a failure to read them never blocks an exchange. */
  private async steeringContext(projectId: ProjectId): Promise<{ text: string; fingerprint: string | null }> {
    try {
      const c = await this.steering?.contextFor(projectId);
      if (c?.text && c.fingerprint && TOKEN.test(c.fingerprint)) return c;
    } catch {
      /* steering unreadable: the exchange goes on without it */
    }
    return { text: "", fingerprint: null };
  }

  /** Stores what the advisor asked to remember in the project memory, and says so in the session. */
  private async keepNotes(projectId: ProjectId, sessionId: SessionId, correlationId: CorrelationId, notes: string[] | undefined): Promise<void> {
    if (!this.steering || !notes?.length) return;
    const kept: string[] = [];
    for (const n of notes.slice(0, 3)) {
      if (await this.steering.remember(projectId, n, "advisor").catch(() => false)) kept.push(n.replace(/\s+/g, " ").trim().slice(0, 500));
    }
    if (kept.length) await this.notice(projectId, sessionId, correlationId, `Saved to project memory: ${kept.join(" | ")}`).catch(() => undefined);
  }

  private async blocked(projectId: ProjectId, sessionId: SessionId, ownerMessage: Message, correlationId: CorrelationId, reason: string, markFailed = true): Promise<RelayOutcome> {
    if (markFailed) await this.store.setDeliveryState(projectId, sessionId, ownerMessage.id, "failed", ACTORS.relay, reason.slice(0, 900));
    const notice = await this.notice(projectId, sessionId, correlationId, reason);
    return { status: "blocked", correlationId, ownerMessage, notice, reason };
  }

  /** Advisor context: owner <-> advisor chat only, newest last, from the durable log. */
  private async history(projectId: ProjectId, sessionId: SessionId): Promise<ConversationTurn[]> {
    const msgs = await this.store.listMessages(projectId, sessionId);
    const turns: ConversationTurn[] = [];
    for (const m of msgs) {
      if (m.kind !== "chat" || m.content.type !== "text") continue;
      if (m.sender.kind === "owner") turns.push({ role: "user", text: m.content.text });
      else if (m.sender.id === ACTORS.advisor.id) turns.push({ role: "assistant", text: m.content.text });
    }
    return turns.slice(-this.historyTurns);
  }

  /**
   * Call on startup, before accepting requests. Any relay hop left
   * `persisted` or `dispatched` by a previous process is marked `unknown`
   * with the reason, and is never re-sent automatically.
   */
  async reconcile(projectId: ProjectId, sessionId: SessionId): Promise<Message[]> {
    if (this.running.has(sessionId)) return [];
    const changed: Message[] = [];
    for (const m of await this.store.listMessages(projectId, sessionId)) {
      const relayHop = (m.sender.kind === "owner" && m.recipients.some((r) => r.id === ACTORS.advisor.id)) || (m.sender.id === ACTORS.advisor.id && m.kind === "instruction");
      if (!relayHop) continue;
      if (m.deliveryState === "persisted") {
        changed.push(await this.store.setDeliveryState(projectId, sessionId, m.id, "unknown", ACTORS.relay, "interrupted before dispatch; not sent; resend if still needed"));
      } else if (m.deliveryState === "dispatched") {
        changed.push(await this.store.setDeliveryState(projectId, sessionId, m.id, "unknown", ACTORS.relay, "interrupted after dispatch; outcome unknown; not re-sent automatically"));
      }
    }
    return changed;
  }
}
