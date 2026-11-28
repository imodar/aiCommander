import { request } from "./client";

/** Direct mode API (apps/server/src/direct). Owner only. */

export interface TmuxSessionView {
  name: string;
  attachedClients: number;
  createdAt: string | null;
  command: string;
  path: string;
  claude: boolean;
  direct?: { id: string; title: string; account: string; nativeSessionId: string; workdir: string; createdAt: string; running: boolean };
}

export interface SourceView {
  id: string;
  label: string;
  kind: "commander" | "local" | "docker";
  projectId: string | null;
  state: "ok" | "error";
  error?: string;
  sudoers?: string;
  /** docker source through Commander's root helper: the root command that allows it. */
  setup?: string;
  sessions: TmuxSessionView[];
}

export interface TmuxSourceConfig {
  id: string;
  label: string;
  kind: "local" | "docker";
  container?: string;
  user?: string;
  socket?: string;
  sudo?: boolean;
  helper?: boolean;
  projectId?: string;
  sudoers?: string;
  /** docker source through Commander's root helper: the root command that allows it. */
  setup?: string;
}

export interface AttachResult {
  id: string;
  readOnly: boolean;
  target: string;
  note?: string;
}

export interface ChannelMember {
  id: string;
  projectId: string;
  name: string;
  source: string;
  session: string;
  createdAt: string;
}

export interface ChannelConnect {
  member: ChannelMember;
  token: string;
  commands: Array<{ url: string; command: string }>;
}

const seg = encodeURIComponent;

export const directApi = {
  view: (projectId: string) => request<{ sources: SourceView[]; paused: boolean }>(`/api/direct/projects/${seg(projectId)}`).then((r) => r.data),
  start: (projectId: string, body: { accountId: string | null; title?: string }) =>
    request<{ id: string; name: string }>(`/api/direct/projects/${seg(projectId)}/sessions`, { method: "POST", body }).then((r) => r.data),
  end: (id: string) => request<void>(`/api/direct/sessions/${seg(id)}`, { method: "DELETE" }),
  sources: () => request<{ sources: TmuxSourceConfig[] }>("/api/direct/sources").then((r) => r.data.sources),
  setSources: (sources: TmuxSourceConfig[]) =>
    request<{ sources: TmuxSourceConfig[] }>("/api/direct/sources", { method: "PUT", body: { sources: sources.map(({ sudoers: _s, setup: _p, ...rest }) => rest) } }).then((r) => r.data.sources),
  attach: (body: { source: string; session: string; cols: number; rows: number; readOnly: boolean; projectId: string | null }) =>
    request<AttachResult>("/api/direct/attach", { method: "POST", body }).then((r) => r.data),
  input: (id: string, data: string, message?: string) =>
    request<void>(`/api/direct/attach/${seg(id)}/input`, { method: "POST", body: message === undefined ? { data } : { data, message } }),
  resize: (id: string, cols: number, rows: number) => request<void>(`/api/direct/attach/${seg(id)}/resize`, { method: "POST", body: { cols, rows } }),
  detach: (id: string) => request<void>(`/api/direct/attach/${seg(id)}`, { method: "DELETE" }),
  channel: (projectId: string) => request<{ members: ChannelMember[]; urls: string[] }>(`/api/direct/projects/${seg(projectId)}/channel`).then((r) => r.data),
  connect: (projectId: string, body: { source: string; session: string; name: string }) =>
    request<ChannelConnect>(`/api/direct/projects/${seg(projectId)}/channel`, { method: "POST", body }).then((r) => r.data),
  disconnect: (id: string) => request<void>(`/api/direct/channel/${seg(id)}`, { method: "DELETE" }),
  streamUrl: (id: string) => `/api/direct/attach/${seg(id)}/stream`,
};
