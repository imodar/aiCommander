import type {
  AuditPage,
  BackupSummary,
  CheckpointInfo,
  CreateEndpointRequest,
  DependencyGraph,
  EndpointView,
  HostActivity,
  PendingRestore,
  PrincipalInfo,
  ProjectAnalytics,
  ProjectLive,
  RecoveryStatus,
  RestoreDryRun,
  SecurityAlert,
  VerificationResult,
  WritePauseState,
} from "@aicommander/contracts";
import { getObserved, post, request, seg } from "./client";

export interface AuditFilters {
  projectId?: string;
  source?: "security" | "store";
  type?: string;
  actorKind?: string;
  before?: string;
  limit?: number;
}

function qs(o: Record<string, string | number | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

const del = (path: string) => request<void>(path, { method: "DELETE" });

/** Operations API: Security & Audit, Backup & Recovery, Endpoints, Analytics, Live. See apps/server/src/ops/routes.ts. */
export const ops = {
  audit: (f: AuditFilters, signal?: AbortSignal) => getObserved<AuditPage>(`/api/audit${qs({ ...f })}`, signal),
  alerts: (signal?: AbortSignal) => getObserved<SecurityAlert[]>("/api/security/alerts", signal),
  principals: (signal?: AbortSignal) => getObserved<PrincipalInfo[]>("/api/security/principals", signal),

  recovery: (signal?: AbortSignal) => getObserved<RecoveryStatus>("/api/recovery", signal),
  setWritePause: (paused: boolean, reason?: string) => post<WritePauseState>("/api/recovery/write-pause", { paused, ...(reason ? { reason } : {}) }).then((r) => r.data),
  verify: () => post<VerificationResult>("/api/recovery/verify").then((r) => r.data),
  checkpoints: (signal?: AbortSignal) => getObserved<CheckpointInfo[]>("/api/recovery/checkpoints", signal),
  createBackup: () => post<BackupSummary>("/api/recovery/backups").then((r) => r.data),
  dryRun: (id: string) => post<RestoreDryRun>(`/api/recovery/backups/${seg(id)}/dry-run`).then((r) => r.data),
  stageRestore: (id: string, confirm: string) => post<{ dryRun: RestoreDryRun; pending: PendingRestore | null }>(`/api/recovery/backups/${seg(id)}/restore`, { confirm }).then((r) => r.data),
  deleteBackup: (id: string) => del(`/api/recovery/backups/${seg(id)}`),
  cancelRestore: () => del("/api/recovery/restore"),

  host: (signal?: AbortSignal) => getObserved<HostActivity>("/api/live", signal),
  projectLive: (pid: string, signal?: AbortSignal) => getObserved<ProjectLive>(`/api/projects/${seg(pid)}/live`, signal),
  analytics: (pid: string, days: number, signal?: AbortSignal) => getObserved<ProjectAnalytics>(`/api/projects/${seg(pid)}/analytics${qs({ days })}`, signal),

  endpoints: (pid: string, signal?: AbortSignal) => getObserved<EndpointView[]>(`/api/projects/${seg(pid)}/endpoints`, signal),
  addEndpoint: (pid: string, body: CreateEndpointRequest) => post<EndpointView>(`/api/projects/${seg(pid)}/endpoints`, body).then((r) => r.data),
  probeEndpoint: (pid: string, id: string) => post<EndpointView>(`/api/projects/${seg(pid)}/endpoints/${seg(id)}/probe`).then((r) => r.data),
  deleteEndpoint: (pid: string, id: string) => del(`/api/projects/${seg(pid)}/endpoints/${seg(id)}`),
  dependencies: (pid: string, signal?: AbortSignal) => getObserved<DependencyGraph>(`/api/projects/${seg(pid)}/dependencies`, signal),
};
