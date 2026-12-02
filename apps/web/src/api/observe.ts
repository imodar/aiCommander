import { request } from "./client";
import type { CommHealth } from "./comms";

/* The observer's read-only views (apps/server/src/observe): agents with their health, metrics, thresholds. */

const seg = encodeURIComponent;

export interface MessagingStats {
  lastAckAt: string | null;
  readLatencyP50Ms: number | null;
  readLatencyMaxMs: number | null;
  readNotStarted: number;
  actionsInFlight: number;
  notices: number;
  wakes: number;
}

export interface WorkerRow {
  key: string;
  kind: "session" | "glm-round" | "service";
  agentId: string | null;
  name: string;
  role: string | null;
  runtime: string;
  account: string | null;
  task: string | null;
  branch: string | null;
  startedAt: string | null;
  lastHeartbeatAt: string | null;
  lastActivityAt: string | null;
  lastProgressAt: string | null;
  state: string;
  waitReason: string | null;
  responsible: string | null;
  unread: number | null;
  openRequests: number | null;
  channel: "connected" | "not connected" | null;
  communication: CommHealth | null;
  messaging: MessagingStats | null;
}

export interface AgentsView {
  observedAt: string;
  freshness: string;
  agents: WorkerRow[];
  errors: string[];
  notObservable: string[];
}

export interface Percentiles {
  count: number;
  p50Ms: number | null;
  p90Ms: number | null;
  maxMs: number | null;
}

export interface GlmCapacity {
  lanes: number | null;
  active: number;
  idle: number | null;
  running: Array<{ id: string; role: string | null; branch: string | null; startedAt: string | null }>;
  queued: Array<{ id: string; requestedAt: string | null }>;
  completedToday: number;
  failedToday: number;
  awaitingReview: Array<{ id: string; result: string | null; at: string | null }>;
  throughput: { lastHour: number; last24h: number };
  idleReasons: string[];
  startedToday: number;
  dailyCap: number | null;
}

export interface MetricsView {
  observedAt: string;
  messageDelivery: { messages: number; readLatency: Percentiles; replyLatency: Percentiles; unreadNow: number; oldestUnreadAt: string | null };
  recovery: Percentiles & { openNow: number };
  glm: { queueWait: Percentiles; roundTime: Percentiles; queuedNow: number; capacity: GlmCapacity } | null;
  notObservable: string[];
}

export interface ThresholdValues {
  queueMinutes?: number;
  maxWakes?: number;
  urgentAckSeconds?: number;
  progressMinutes?: number;
  promptMinutes?: number;
  downMinutes?: number;
  heartbeatMinutes?: number;
  glmIdleMinutes?: number;
  resultMinutes?: number;
}

export interface ThresholdsView {
  defaults: Required<ThresholdValues>;
  effective: Required<ThresholdValues>;
  values: ThresholdValues;
  agents: Record<string, Pick<ThresholdValues, "queueMinutes" | "maxWakes" | "urgentAckSeconds" | "progressMinutes">>;
  setAt?: string;
  setBy?: string;
}

export const observeViewsApi = {
  agents: (projectId: string, signal?: AbortSignal) => request<AgentsView>(`/api/observe/projects/${seg(projectId)}/agents`, signal ? { signal } : {}).then((r) => r.data),
  metrics: (projectId: string, signal?: AbortSignal) => request<MetricsView>(`/api/observe/projects/${seg(projectId)}/metrics`, signal ? { signal } : {}).then((r) => r.data),
  thresholds: (projectId: string) => request<ThresholdsView>(`/api/observe/projects/${seg(projectId)}/thresholds`).then((r) => r.data),
  setThresholds: (projectId: string, body: { values: ThresholdValues; agents: ThresholdsView["agents"] }) =>
    request<ThresholdsView>(`/api/observe/projects/${seg(projectId)}/thresholds`, { method: "PUT", body }).then((r) => r.data),
};
