/*
 * What the external MCP endpoint can ask of Commander beyond the file store: the shared services the
 * server implements (apps/server/src/integrations/mcp-services.ts). Kept as an interface here so this
 * package stays free of server code. Every call carries the authenticated caller; the server decides
 * scope and authority from it, never from tool arguments or message text.
 */

export interface McpCaller {
  /** OAuth client id of the connection (the external advisor). */
  clientId: string;
  /** Registered client name, for display only. */
  clientName?: string | undefined;
  ownerId: string;
  scopes: string[];
}

/** Every read answer says where it came from, when, and how sure it is. */
export interface Evidence<T> {
  data: T;
  sources: Array<{ source: string; observedAt: string | null; confidence: "verified" | "reported" | "inferred" | "unknown"; note?: string }>;
  /** What could not be observed, said plainly instead of guessed. */
  unknowns: string[];
}

export interface SendInput {
  projectId: string;
  /** Agent name in the project (for example "orch"); never creates an agent. */
  to: string;
  text: string;
  action?: string | undefined;
  idempotencyKey: string;
  /** high: the receiver should see it at its next safe point; critical is for the owner only. */
  priority?: "high" | "normal" | "low" | undefined;
  refs?: string[] | undefined;
  /** Send as the owner's instruction, under a delegation the owner made for this connection (else refused). */
  asOwnerDelegate?: boolean | undefined;
}

export interface SwitchInput {
  projectId: string;
  agent: string;
  /** Account folder (".claude-b") or Commander account id. */
  toAccount: string;
  reason: string;
  idempotencyKey: string;
}

export interface RecoveryInput {
  projectId: string;
  agent: string;
  /** restart_session: restart it from Commander with its own launch settings; enable_hooks: turn Commander's hooks on (applies at its next start). */
  action: "restart_session" | "enable_hooks";
  reason: string;
  idempotencyKey: string;
}

export interface CommanderServices {
  capabilities(caller: McpCaller): Promise<Evidence<unknown>>;
  projectStatus(caller: McpCaller, projectId: string): Promise<Evidence<unknown>>;
  listAgents(caller: McpCaller, projectId: string): Promise<Evidence<unknown>>;
  agentStatus(caller: McpCaller, projectId: string, agent: string): Promise<Evidence<unknown>>;
  bottlenecks(caller: McpCaller, projectId: string): Promise<Evidence<unknown>>;
  pendingApprovals(caller: McpCaller, projectId: string): Promise<Evidence<unknown>>;
  messageStatus(caller: McpCaller, messageId: string): Promise<Evidence<unknown>>;
  /** Messages this connection sent (newest first), each with its state and the replies' text: no id needed. */
  myMessages(caller: McpCaller, input: { projectId?: string | undefined; onlyAnswered?: boolean | undefined; limit?: number | undefined }): Promise<Evidence<unknown>>;
  /** Persists and dispatches; returns as soon as the message is stored (follow it with messageStatus). */
  sendToAgent(caller: McpCaller, input: SendInput): Promise<{ messageId: string; status: string; duplicate: boolean; authority?: string }>;
  /** Per agent: can it read its inbox (from evidence), its unread and in-flight messages, and open communication incidents. */
  communicationHealth(caller: McpCaller, projectId: string): Promise<Evidence<unknown>>;
  /** The project's messages, newest first, as metadata (text only of this connection's own messages). */
  messageHistory(caller: McpCaller, input: { projectId: string; agent?: string | undefined; limit?: number | undefined }): Promise<Evidence<unknown>>;
  /** Files a recovery request for the owner to decide in Commander (never runs it). */
  requestRecovery(caller: McpCaller, input: RecoveryInput): Promise<{ requestId: string; state: string; next: string; duplicate: boolean }>;
  /** Withdraws a message this connection sent that its receiver has not read yet. */
  cancelMessage(caller: McpCaller, input: { messageId: string; reason?: string | undefined }): Promise<{ messageId: string; status: string }>;
  /** Never switches by itself: files an owner approval and returns its id as the operation to follow. */
  requestAccountSwitch(caller: McpCaller, input: SwitchInput): Promise<{ operationId: string; state: string; next: string; duplicate: boolean }>;
}

/** Thrown by a service for a refusal the caller should see (scope, controls, not found). */
export class ServiceRefusal extends Error {
  constructor(
    readonly code: "forbidden" | "not_found" | "conflict" | "invalid_input" | "unavailable",
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}
