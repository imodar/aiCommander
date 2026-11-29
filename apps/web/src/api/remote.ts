import { request, seg } from "./client";

/** Agents on other computers that talk through GitHub issues (apps/server/src/github/remote-agents.ts). */

export interface IssueThread {
  number: number;
  title: string;
  state: "open" | "closed";
  url: string;
  updatedAt: string | null;
  commentCount: number;
  comments: Array<{ id: number; author: string; at: string; body: string; url: string }>;
}

export interface RemoteAgentView {
  name: string;
  login: string;
  issues: Array<{ number: number; title: string; state: "open" | "closed"; url: string; updatedAt: string | null }>;
  thread: IssueThread | null;
  lastAt: string | null;
  error: string | null;
}

export const remoteApi = {
  list: (pid: string, signal?: AbortSignal) => request<{ agents: RemoteAgentView[] }>(`/api/projects/${seg(pid)}/remote-agents`, signal ? { signal } : {}).then((r) => r.data.agents),
  set: (pid: string, agents: Array<{ name: string; login: string }>) =>
    request<{ agents: Array<{ name: string; login: string }> }>(`/api/projects/${seg(pid)}/remote-agents`, { method: "PUT", body: { agents } }).then((r) => r.data.agents),
  issue: (pid: string, name: string, n: number, signal?: AbortSignal) =>
    request<IssueThread>(`/api/projects/${seg(pid)}/remote-agents/${seg(name)}/issues/${n}`, signal ? { signal } : {}).then((r) => r.data),
};
