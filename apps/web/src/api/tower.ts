import type { TowerEvidenceFile, TowerPullDetail, TowerSettings, TowerSnapshot, TowerTask, TowerTaskDetail } from "@aicommander/contracts";
import { get, put, seg } from "./client";

/** Factory Control Tower (owner-only, plain JSON, not the Observed envelope). See apps/server tower routes. */
export interface TowerTasksResponse {
  observedAt: string | null;
  planRef: string | null;
  tasks: TowerTask[];
}

export interface TowerSettingsResponse {
  settings: TowerSettings;
  effective: { planRef: string | null; repo: string | null };
}

const base = (pid: string) => `/api/tower/projects/${seg(pid)}`;

export const towerApi = {
  snapshot: (pid: string, signal?: AbortSignal) => get<TowerSnapshot>(base(pid), signal),
  tasks: (pid: string, signal?: AbortSignal) => get<TowerTasksResponse>(`${base(pid)}/tasks`, signal),
  task: (pid: string, taskId: string, signal?: AbortSignal) => get<TowerTaskDetail>(`${base(pid)}/tasks/${seg(taskId)}`, signal),
  pull: (pid: string, n: number, signal?: AbortSignal) => get<TowerPullDetail>(`${base(pid)}/pulls/${seg(String(n))}`, signal),
  evidence: (pid: string, path: string, signal?: AbortSignal) =>
    get<TowerEvidenceFile>(`${base(pid)}/evidence?${new URLSearchParams({ path }).toString()}`, signal),
  settings: (pid: string, signal?: AbortSignal) => get<TowerSettingsResponse>(`${base(pid)}/settings`, signal),
  saveSettings: (pid: string, settings: TowerSettings) => put<TowerSettingsResponse>(`${base(pid)}/settings`, settings).then((r) => r.data),
};
