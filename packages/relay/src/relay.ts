import { type ActorRef, type CorrelationId, type EventOf, type Message, MAX_INLINE_TEXT_BYTES, newId, type ProjectId, type SessionId } from "@aicommander/contracts";
import { createHash } from "node:crypto";
import { type CommanderStore, isStoreError } from "@aicommander/filestore";
import type { Advisor, ConversationTurn, Orchestrator, OrchestratorResult, SubagentDefinition } from "./adapters";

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

/** Which role is working in a session right now. */
export type RelayPhase = "advisor" | "orchestrator";

const RUNTIME_REF = { advisor: "runtime.advisor", orchestrator: "runtime.orchestrator" } as const;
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
  private readonly historyTurns: number;
  private readonly requestTimeoutMs: number;
  private readonly projectAgents: RelayOptions["projectAgents"];

  constructor(
    private readonly store: CommanderStore,
    private readonly advisor: Advisor,
    private readonly orchestrator: Orchestrator,
    opts: RelayOptions = {},
  ) {
    this.historyTurns = opts.historyTurns ?? 40;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 20 * 60_000;
    this.projectAgents = opts.projectAgents;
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
  async submit(projectId: ProjectId, sessionId: SessionId, owner: ActorRef, text: string, clientMessageId?: Message["id"], hooks: { onAccepted?: (m: Message, duplicate: boolean) => void } = {}): Promise<RelayOutcome> {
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
        recipients: [ACTORS.advisor],
        kind: "chat",
        content: { type: "text", text },
        correlationId,
      });
      hooks.onAccepted?.(ownerMessage, duplicate);
      if (duplicate) {
        // Retry of an already-accepted message: never run it twice.
        return this.blocked(projectId, sessionId, ownerMessage, ownerMessage.correlationId ?? correlationId, "This message was already received; it was not sent again.", false);
      }
      return await this.run(projectId, sessionId, ownerMessage, correlationId, ac.signal);
    } finally {
      clearTimeout(timer);
      this.running.delete(sessionId);
      this.phase.delete(sessionId);
    }
  }

  private async run(projectId: ProjectId, sessionId: SessionId, ownerMessage: Message, correlationId: CorrelationId, signal: AbortSignal): Promise<RelayOutcome> {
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
        askOrchestrator: (question) => this.askOrchestrator(orchestrator, orchestratorLabel, projectId, sessionId, correlationId, question, signal),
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
      resourceRefs: [{ system: RUNTIME_REF.advisor, id: advisorLabel }],
    });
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
    const prefix = await this.orchestratorContext(projectId, sessionId, orchestrator.runtime, label);
    const question = fitInline(prefix + rawQuestion);
    const { message: instruction } = await this.store.appendMessage(projectId, sessionId, {
      sender: ACTORS.advisor,
      recipients: [ACTORS.orchestrator],
      kind: "instruction",
      content: { type: "text", text: question },
      correlationId,
      resourceRefs: [{ system: RUNTIME_REF.orchestrator, id: label }],
    });
    hop.instructionId = instruction.id;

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

    const binding = await this.activeBinding(projectId, sessionId, orchestrator.runtime);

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
    try {
      res = await orchestrator.run({ prompt: question, resumeNativeSessionId: binding?.nativeSessionId, signal, ...(Object.keys(agents).length ? { agents } : {}) });
    } catch (e) {
      // An adapter that throws (for example while preparing its config dir) is a failed run, not a stuck one.
      res = { ok: false, text: "", nativeSessionId: null, error: `orchestrator failed: ${e instanceof Error ? redactError(e.message) : "unknown error"}`, toolUses: [] };
    } finally {
      if (this.running.has(sessionId)) this.phase.set(sessionId, "advisor");
    }
    await this.complete(projectId, op.operationId, res.ok ? "succeeded" : "failed", res.error);
    hop.completed = true;

    if (res.nativeSessionId && res.nativeSessionId !== binding?.nativeSessionId) {
      await this.bind(projectId, sessionId, orchestrator.runtime, res.nativeSessionId);
    }

    if (!res.ok) {
      const why = res.error ?? "unknown error";
      await this.store.setDeliveryState(projectId, sessionId, instruction.id, "failed", ACTORS.orchestrator, why.slice(0, 900));
      hop.finalized = true;
      if (res.text) await this.reply(projectId, sessionId, correlationId, res.text, delegated(res));
      return `The orchestrator request failed: ${why}${res.text ? `\nPartial output:\n${res.text}` : ""}`;
    }
    await this.reply(projectId, sessionId, correlationId, res.text || "(no text)", delegated(res));
    await this.store.setDeliveryState(projectId, sessionId, instruction.id, "delivered", ACTORS.orchestrator, `turns=${res.numTurns ?? "?"} tools=${res.toolUses.length}`);
    return res.text || "(the orchestrator returned no text)";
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
   * Text placed before an orchestrator instruction:
   * - no active native session for this runtime but the session has history: a brief of the
   *   recent conversation, so a new orchestrator (other account or provider) loses nothing;
   * - same native session but the model changed since the last instruction: a one-line note.
   */
  private async orchestratorContext(projectId: ProjectId, sessionId: SessionId, runtime: string, label: string): Promise<string> {
    const msgs = await this.store.listMessages(projectId, sessionId);
    const prev = msgs.filter((m) => m.kind === "instruction" && m.recipients.some((r) => r.id === ACTORS.orchestrator.id)).map((m) => refLabel(m, RUNTIME_REF.orchestrator)).filter((l): l is string => !!l).at(-1);
    const changed = prev && prev !== label ? `You now run on ${label}; earlier orchestrator work in this session ran on ${prev}.` : "";
    const binding = await this.activeBinding(projectId, sessionId, runtime);
    const who = (m: Message) => (m.sender.kind === "owner" ? "Owner" : m.sender.id === ACTORS.advisor.id ? "Advisor" : m.sender.id === ACTORS.orchestrator.id ? "Orchestrator" : null);
    const chat = msgs.filter((m) => m.kind === "chat" && m.content.type === "text" && who(m));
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
      return `[Commander context: you are starting a new session inside an ongoing Commander conversation.${changed ? ` ${changed}` : ""} Recent messages from its durable log, oldest first:]\n${lines.join("\n")}\n[End of context. The advisor's request follows.]\n\n`;
    }
    return changed ? `[Commander note: ${changed}]\n\n` : "";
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
