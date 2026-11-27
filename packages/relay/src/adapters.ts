/**
 * Runtime adapter contracts for the advisor/orchestrator relay.
 *
 * ARCHITECTURE.md "Runtime integration contract": a capability the runtime
 * cannot provide reports `unsupported`/`not_configured`, never success.
 * Adapters hold no platform state; the relay persists every hop through the
 * store.
 */

export type AdapterState = "ready" | "not_configured";

export interface AdapterStatus {
  runtime: string;
  state: AdapterState;
  /** Human-readable reason for any state other than `ready`. Never contains secrets. */
  reason?: string;
  /** Model the adapter will call when ready. */
  model?: string;
  capabilities: {
    sendMessage: "supported" | "unsupported";
    streamEvents: "supported" | "unsupported";
    resume: "supported" | "unsupported";
    cancel: "supported" | "unsupported";
  };
}

/** One turn of the conversation the advisor sees. Built from persisted messages only. */
export interface ConversationTurn {
  role: "user" | "assistant";
  text: string;
}

/** A project agent the orchestrator may delegate to (Claude Code subagent). */
export interface SubagentDefinition {
  description: string;
  prompt: string;
  /** Read-only subset; anything else is dropped by the adapter. */
  tools?: string[] | undefined;
  /** Claude model alias or id; absent = inherit the orchestrator's. */
  model?: string | undefined;
}

/**
 * Where a project's code lives: a folder on this machine, or a folder on the project's own
 * server reached with the machine's ssh client (its keys, its known_hosts; nothing is stored).
 */
export type WorkLocation =
  | { kind: "local"; path: string }
  | { kind: "ssh"; destination: string; port?: number | undefined; path: string; claudePath?: string | undefined };

/** A project's work location with what the orchestrator may do there. */
export type RunWorkspace = WorkLocation & {
  /** read = Read/Glob/Grep. write = also edit files there and run the allowed command prefixes. */
  access: "read" | "write";
  allowedCommands: readonly string[];
  /**
   * An orchestrator session that already exists there (started by the owner in a terminal).
   * When the Commander session has no native session of its own yet, this one is continued
   * instead of starting a new one. If it cannot be continued the run fails; nothing else is started.
   */
  existingSession?: { sessionId: string } | undefined;
};

export interface OrchestratorRequest {
  prompt: string;
  /** The project's work location; absent = the adapter's configured default folder, read-only. */
  workspace?: RunWorkspace | undefined;
  /** Native runtime session to continue, from a persisted runtime binding. */
  resumeNativeSessionId?: string | undefined;
  signal: AbortSignal;
  /** The session's project agents, keyed by name; adapters that cannot delegate ignore them. */
  agents?: Record<string, SubagentDefinition> | undefined;
}

export type OrchestratorEvent =
  | { type: "session"; nativeSessionId: string }
  | { type: "tool_use"; tool: string }
  | { type: "text"; text: string };

export interface OrchestratorResult {
  ok: boolean;
  text: string;
  nativeSessionId: string | null;
  error?: string;
  numTurns?: number;
  costUsd?: number;
  toolUses: string[];
  /** true when this run continued the work location's existing session rather than one of Commander's own. */
  continuedExisting?: boolean;
}

export interface Orchestrator {
  /** Runtime name used for runtime bindings, e.g. "claude-code". */
  readonly runtime: string;
  status(): AdapterStatus;
  run(req: OrchestratorRequest, onEvent?: (e: OrchestratorEvent) => void): Promise<OrchestratorResult>;
  /** Switching adapters return the adapter to use for one whole exchange (Agent Studio choice). */
  resolve?(): Promise<Orchestrator>;
  /** Like resolve(), plus a short label of the provider/model chosen (for change tracking). */
  choose?(): Promise<{ adapter: Orchestrator; label: string }>;
}

export interface AdvisorRequest {
  /**
   * Conversation from Commander's own log, newest last. The final turn is the
   * owner's new message. Advisors with a native thread may send only that turn
   * when resuming.
   */
  history: ConversationTurn[];
  /** Advisor's native thread to continue, from a persisted runtime binding. */
  resumeNativeSessionId?: string | undefined;
  signal: AbortSignal;
  /**
   * Called before every advisor turn after the first. Resolves with a reason
   * when nothing may be dispatched any more (project or session paused,
   * archived or closed meanwhile); the advisor must then stop without another
   * provider call. Optional so simple advisors and tests can omit it.
   */
  mayContinue?: (() => Promise<string | null>) | undefined;
  /**
   * Called when the advisor decides to consult the orchestrator. The relay
   * persists and dispatches the request and resolves with the text the
   * advisor should see (including failure notices).
   */
  askOrchestrator: (question: string) => Promise<string>;
}

export interface AdvisorResult {
  ok: boolean;
  text: string;
  error?: string;
  orchestratorCalls: number;
  /** Native advisor thread id, when the runtime keeps one (Codex). */
  nativeSessionId?: string | null;
  /** Short lasting facts the advisor asked to keep in the project's memory (Commander steering). */
  memoryNotes?: string[] | undefined;
}

export interface Advisor {
  /** Runtime name used for runtime bindings, e.g. "openai" or "codex". */
  readonly runtime: string;
  status(): AdapterStatus;
  respond(req: AdvisorRequest): Promise<AdvisorResult>;
  /** Switching adapters return the adapter to use for one whole exchange (Agent Studio choice). */
  resolve?(): Promise<Advisor>;
  /** Like resolve(), plus a short label of the provider/model chosen (for change tracking). */
  choose?(): Promise<{ adapter: Advisor; label: string }>;
}
