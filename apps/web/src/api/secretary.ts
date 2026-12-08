import { request } from "./client";

/*
 * The secretary behind Commander's "Ask Commander" box (apps/server/src/secretary) and the live agent
 * tree read from Claude Code's own transcript files (apps/server/src/direct/activity.ts). Owner only.
 */

const seg = encodeURIComponent;

export type Route = "answer" | "research" | "new_session" | "to_agent";
export type Model = "haiku" | "sonnet" | "opus";

export interface SecretaryRequest {
  id: string;
  at: string;
  updatedAt: string;
  text: string;
  forced?: boolean;
  status: "triaging" | "answered" | "researching" | "waiting_slot" | "started" | "sent" | "failed";
  decision?: { route: Route; model: Model; agent: string; title: string; answer: string; reason: string };
  answer?: string;
  session?: { id: string; name: string };
  messageId?: string;
  error?: string;
  /** For requests sent to an agent: the message's delivery state now. */
  delivery?: string;
}

export interface SecretarySettings {
  schemaVersion: 1;
  accountId: string | null;
  model: "haiku" | "sonnet";
  maxParallel: number;
}

export interface AgentNode {
  kind: "session" | "subagent";
  id: string;
  name: string;
  title: string | null;
  lastPrompt: string | null;
  currentStep: string | null;
  lastTool: { name: string; detail: string | null } | null;
  model: string | null;
  /** The session's own to-do list or tasks, in order. */
  plan: PlanItem[];
  /** Tokens it used (each message counted once) and how full its context is. */
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; context: number | null } | null;
  idleSeconds: number | null;
  state: "working" | "idle" | "done" | "unknown";
  children: AgentNode[];
}

export interface PlanItem {
  id: string;
  text: string;
  active: string | null;
  status: "pending" | "in_progress" | "completed";
}

export interface AgentTree {
  at: string;
  sources: Array<{
    id: string;
    label: string;
    kind: "commander" | "local" | "docker";
    error?: string;
    sessions: Array<{ tmuxSession: string | null; running: boolean; directId?: string; label?: string; model?: string; secretaryRequest?: string; node: AgentNode }>;
  }>;
}

export const secretaryApi = {
  list: (projectId: string, signal?: AbortSignal) =>
    request<{ requests: SecretaryRequest[]; settings: SecretarySettings; busy: number | null }>(`/api/secretary/projects/${seg(projectId)}/requests`, signal ? { signal } : {}).then((r) => r.data),
  ask: (projectId: string, body: { text: string; idempotencyKey: string; route?: Route; model?: Model; agent?: string }) =>
    request<{ request: SecretaryRequest; duplicate: boolean }>(`/api/secretary/projects/${seg(projectId)}/requests`, { method: "POST", body }).then((r) => r.data.request),
  redo: (projectId: string, id: string, body: { route?: Route; model?: Model; agent?: string }) =>
    request<{ request: SecretaryRequest }>(`/api/secretary/projects/${seg(projectId)}/requests/${seg(id)}/redo`, { method: "POST", body }).then((r) => r.data.request),
  saveSettings: (body: { accountId: string | null; model: "haiku" | "sonnet"; maxParallel: number }) => request<SecretarySettings>("/api/secretary/settings", { method: "PUT", body }).then((r) => r.data),
  tree: (projectId: string, signal?: AbortSignal) => request<AgentTree>(`/api/direct/projects/${seg(projectId)}/tree`, signal ? { signal } : {}).then((r) => r.data),
};
