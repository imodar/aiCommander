import { request } from "./client";

/*
 * Messages to existing sessions, the project's HOLD / FREEZE / STOP, account switch operations and the
 * observer's incidents (apps/server/src/comms, direct/switch.ts, observe/). Owner only.
 */

const seg = encodeURIComponent;

export type DeliveryStatus = "stored" | "queued" | "woken" | "uncertain" | "received" | "replied" | "failed" | "cancelled" | "expired";
export type Priority = "critical" | "high" | "normal" | "low";
export type ActionState = "accepted" | "in_progress" | "blocked" | "done" | "declined";
export type ProjectControlState = "none" | "hold" | "freeze" | "stop";

export interface CommsMessage {
  id: string;
  projectId: string;
  from: { kind: "owner" | "advisor" | "agent" | "service"; id: string; name: string; delegation?: { id: string; by: string } };
  authority: "owner-instruction" | "owner-delegated" | "advice" | "peer-request" | "commander-notice";
  to: { agentId: string; name: string };
  kind: "message" | "request";
  action?: string;
  replyTo?: string;
  status: DeliveryStatus;
  waitReason?: string;
  submittedAt: string;
  receivedAt?: string;
  repliedAt?: string;
  replies: string[];
  actionState?: ActionState;
  actionNote?: string;
  wakes: number;
  lastWake?: { at: string; result: "pending" | "submitted" | "not_typed" | "uncertain"; reason?: string };
  failedReason?: string;
  priority?: Priority;
  refs?: string[];
  correlationId?: string;
  expiresAt?: string;
  /** transport: stored; agent: the receiver itself read it; execution: it accepted the action; completion: reported done. */
  acks?: { transport: string; agent: string | null; execution: string | null; completion: { at: string; evidence: string | null } | null };
}

export interface CommsAgent {
  agentId: string;
  name: string;
  origin: "native" | "direct";
  source: string;
  session: string;
  binding: { generation: number; state: "active" | "switching" | "stopped" | "unknown"; account: string | null; nativeSessionId: string | null };
  pending: number;
  /** Can it read its inbox: verified only by a channel call from its current runtime. */
  communication?: CommHealth | null;
}

export interface CommHealth {
  state: "verified" | "unverified" | "broken" | "not_connected";
  reason: string;
  runtimeStartedAt: string | null;
  lastCallAt: string | null;
  unread: number;
  oldestUnreadAt: string | null;
  missingTools?: string[];
}

export interface ControlEntry {
  state: ProjectControlState;
  reason?: string;
  setAt?: string;
  setBy?: string;
}

export type SwitchStep = "requested" | "preflight" | "safe_point" | "old_stopped" | "transferred" | "launched" | "verified" | "committed" | "refused" | "failed" | "interrupted" | "rolled_back" | "abandoned";

export interface SwitchOperation {
  id: string;
  agent: string;
  source: string;
  session: string;
  from: string;
  to: string;
  mode: "idle" | "interrupt";
  step: SwitchStep;
  reached: SwitchStep;
  requestedAt: string;
  finishedAt?: string;
  history: Array<{ at: string; step: string; outcome: "started" | "ok" | "failed"; detail: string }>;
  auth?: { loggedIn: boolean; authMethod: string | null; apiProvider: string | null; verdict: string };
  quota: "unknown";
  workers?: Array<{ name: string; kind: string; state: "surviving" | "completed" | "interrupted" | "unknown"; evidence: string }>;
  failure?: { step: string; reason: string; recovery: Array<"retry" | "rollback" | "abandon" | "accept"> };
  warning?: string;
}

export interface IncidentEvidence {
  source: string;
  observedAt: string;
  value: string;
  confidence: string;
}

export interface Incident {
  id: string;
  rule: string;
  projectId: string | null;
  subject: string;
  scope: string;
  title: string;
  impact: string;
  responsibleActor: string;
  allowedNextAction: "none" | "notify_responsible_agent" | "owner_decision";
  status: "open" | "resolved";
  evidence: IncidentEvidence[];
  firstSeen: string;
  lastSeen: string;
  resolvedAt: string | null;
  attempts: Array<{ n: number; at: string; result: string; reason?: string }>;
  escalated: boolean;
  suppressed: string | null;
  /** The agent it is about: name, and "<source>/<session>" when its session is known. */
  agent?: { name: string; key: string | null } | null;
}

export interface IncidentsView {
  open: Incident[];
  resolved: Incident[];
  host: { open: Incident[]; resolved: Incident[] };
  evaluatedAt: string | null;
  coverage: Array<{ rule: string; note: string }>;
}

/** A fresh idempotency key for one owner action (a retry of the same click reuses it). */
export function newKey(prefix: string): string {
  const r = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID().replace(/-/g, "").slice(0, 20) : Math.random().toString(36).slice(2, 14);
  return `${prefix}-${r}`;
}

export const commsApi = {
  messages: (projectId: string, signal?: AbortSignal) =>
    request<{ messages: CommsMessage[]; control: ControlEntry }>(`/api/comms/projects/${seg(projectId)}/messages`, signal ? { signal } : {}).then((r) => r.data),
  message: (id: string) =>
    request<{ message: CommsMessage & { text: string }; replies: Array<CommsMessage & { text: string }>; timeline?: Array<{ at: string; step: string; detail: string }> }>(`/api/comms/messages/${seg(id)}`).then((r) => r.data),
  cancel: (id: string, reason?: string) => request<{ message: CommsMessage }>(`/api/comms/messages/${seg(id)}/cancel`, { method: "POST", body: reason ? { reason } : {} }).then((r) => r.data.message),
  send: (projectId: string, body: { to: string; text: string; action?: string; idempotencyKey: string; priority?: Priority }) =>
    request<{ message: CommsMessage; duplicate: boolean }>(`/api/comms/projects/${seg(projectId)}/messages`, { method: "POST", body }).then((r) => r.data),
  agents: (projectId: string, signal?: AbortSignal) => request<{ agents: CommsAgent[] }>(`/api/comms/projects/${seg(projectId)}/agents`, signal ? { signal } : {}).then((r) => r.data.agents),
  setControl: (projectId: string, body: { state: ProjectControlState; reason: string }) =>
    request<ControlEntry>(`/api/comms/projects/${seg(projectId)}/control`, { method: "PUT", body }).then((r) => r.data),
};

export interface Delegation {
  id: string;
  clientId: string;
  clientName: string;
  agents: string[];
  kinds: Array<"message" | "request">;
  maxPriority: "high" | "normal" | "low";
  note: string;
  createdAt: string;
  createdBy: string;
  expiresAt: string;
  revokedAt?: string;
  uses: number;
  lastUsedAt?: string;
  active: boolean;
}

export const delegationApi = {
  list: (projectId: string) =>
    request<{ delegations: Delegation[]; clients: Array<{ clientId: string; clientName?: string; scopes: string[] }> }>(`/api/comms/projects/${seg(projectId)}/delegations`).then((r) => r.data),
  create: (projectId: string, body: { clientId: string; agents: string[]; kinds: Array<"message" | "request">; maxPriority: "high" | "normal" | "low"; hours: number; note: string }) =>
    request<{ delegation: Delegation }>(`/api/comms/projects/${seg(projectId)}/delegations`, { method: "POST", body }).then((r) => r.data.delegation),
  revoke: (projectId: string, id: string) => request<{ delegation: Delegation }>(`/api/comms/projects/${seg(projectId)}/delegations/${seg(id)}/revoke`, { method: "POST", body: {} }).then((r) => r.data.delegation),
};

export const mirrorApi = {
  get: (projectId: string) => request<{ enabled: boolean; issue?: number; writesAllowed: boolean; lastDigestAt?: string; lastError?: string }>(`/api/comms/projects/${seg(projectId)}/mirror`).then((r) => r.data),
  set: (projectId: string, body: { issue: number; enabled: boolean }) =>
    request<{ enabled: boolean; issue?: number; writesAllowed: boolean; lastDigestAt?: string; lastError?: string }>(`/api/comms/projects/${seg(projectId)}/mirror`, { method: "PUT", body }).then((r) => r.data),
};

export const switchApi = {
  start: (projectId: string, body: { source: string; session: string; account: string; mode?: "idle" | "interrupt" }) =>
    request<{ operation: SwitchOperation }>(`/api/direct/projects/${seg(projectId)}/native/switch`, { method: "POST", body }).then((r) => r.data.operation),
  get: (id: string) => request<{ operation: SwitchOperation }>(`/api/direct/switch/${seg(id)}`).then((r) => r.data.operation),
  list: (projectId: string, signal?: AbortSignal) =>
    request<{ operations: SwitchOperation[] }>(`/api/direct/projects/${seg(projectId)}/switches`, signal ? { signal } : {}).then((r) => r.data.operations),
  recover: (id: string, action: "retry" | "rollback" | "abandon" | "accept") =>
    request<{ operation: SwitchOperation }>(`/api/direct/switch/${seg(id)}/recover`, { method: "POST", body: { action } }).then((r) => r.data.operation),
};

export const observeApi = {
  incidents: (projectId: string, signal?: AbortSignal) => request<IncidentsView>(`/api/observe/projects/${seg(projectId)}/incidents`, signal ? { signal } : {}).then((r) => r.data),
  /** Commander's reminders start again and the project is checked now. */
  retry: (projectId: string, id: string) => request<IncidentsView>(`/api/observe/projects/${seg(projectId)}/incidents/${seg(id)}/retry`, { method: "POST", body: {} }).then((r) => r.data),
  /** Hidden until its state changes. */
  dismiss: (projectId: string, id: string) => request<IncidentsView>(`/api/observe/projects/${seg(projectId)}/incidents/${seg(id)}/dismiss`, { method: "POST", body: {} }).then((r) => r.data),
};
