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
  startNative: (projectId: string, body: { source: string; session: string }) =>
    request<{ restarted: boolean; resumes: "own" | "latest" | "new"; launch: string[]; launchKnown: boolean; hooks?: boolean }>(`/api/direct/projects/${seg(projectId)}/native/start`, { method: "POST", body }).then((r) => r.data),
  setNativeHooks: (projectId: string, body: { source: string; session: string; on: boolean }) =>
    request<{ hooks: boolean; appliesAt: string }>(`/api/direct/projects/${seg(projectId)}/native/hooks`, { method: "POST", body }).then((r) => r.data),
  nativeAccounts: (projectId: string, source: string, fresh = false) =>
    request<{ accounts: NativeAccount[] }>(`/api/direct/projects/${seg(projectId)}/native/accounts?source=${encodeURIComponent(source)}${fresh ? "&fresh=1" : ""}`).then((r) => r.data.accounts),
  nativeSignin: (projectId: string, body: { source: string; account: string }) =>
    request<{ session: string; config: string }>(`/api/direct/projects/${seg(projectId)}/native/signin`, { method: "POST", body }).then((r) => r.data),
  nativeProcesses: (projectId: string, source: string) =>
    request<{ processes: AccountProcess[] }>(`/api/direct/projects/${seg(projectId)}/native/processes?source=${encodeURIComponent(source)}`).then((r) => r.data.processes),
  forgetNative: (projectId: string, body: { source: string; session: string }) => request<void>(`/api/direct/projects/${seg(projectId)}/native/forget`, { method: "POST", body }),
  streamUrl: (id: string) => `/api/direct/attach/${seg(id)}/stream`,
};

/** A running Claude Code process where a source's sessions run, and the account folder it uses. */
export interface AccountProcess {
  config: string;
  pid: number;
  sessionId: string | null;
  tmuxSession: string | null;
  cwd: string | null;
}

/** A Claude account signed in where a session runs: its config folder there (".claude" = the default sign-in). */
export interface NativeAccount {
  config: string;
  signedIn: boolean;
  email: string | null;
}

/** The project screen (GET /api/direct/projects/:pid/live). */
export type ChannelState =
  | { state: "connected"; name: string; restartNeeded: boolean; memory?: "commander" | "pending" | "failed"; memoryReason?: string }
  | { state: "connecting" }
  | { state: "at-next-start" }
  | { state: "manual"; reason: string; button: boolean };

export interface LiveSession {
  source: string;
  sourceLabel: string;
  sourceKind: "commander" | "local" | "docker";
  name: string;
  title: string;
  claude: boolean;
  command: string;
  path: string;
  running: boolean;
  state: "working" | "waiting" | "idle" | "stopped" | "unknown";
  attachedClients: number;
  createdAt: string | null;
  preview: string[] | null;
  direct?: TmuxSessionView["direct"];
  /** A Claude Code session Commander remembers but did not start (orch, tl): Start or Restart it from here. */
  native?: { resumes: "own" | "latest" | "new"; startedAt?: string; account: string | null; hooks?: boolean };
  channel: ChannelState;
}

/** The GLM coder lane: a service working request files in rounds (no tmux session). */
export interface LaneRound {
  id: string;
  state: "queued" | "working" | "answered";
  summary: string;
  role: string | null;
  branch: string | null;
  requestedAt: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  commits: string[];
  uncommitted: number | null;
  log: string[] | null;
  outcome: string | null;
}

export interface LaneView {
  name: string;
  heartbeatAt: string | null;
  alive: boolean | null;
  paused: string | null;
  parallel: number | null;
  dailyCap: number | null;
  startedToday: number;
  rounds: LaneRound[];
  logFix: string | null;
}

export interface LaneScreen {
  target: string;
  log: string[] | null;
  logAt: string | null;
  activity: string[];
  logFix: string | null;
}

export interface ChatMessage {
  role: "you" | "agent" | "tool" | "note" | "ask";
  text: string;
}

export interface LiveView {
  paused: boolean;
  /** One root command that lets Commander reach every source it cannot reach yet. */
  fix: { command: string; sources: string[] } | null;
  /** The root command that updates the installed docker helper to this Commander version (null: up to date). */
  helperUpdate?: string | null;
  sources: Array<Omit<SourceView, "sessions"> & { setup?: string }>;
  sessions: LiveSession[];
  channel: Array<{ id: string; from: string; to: string[]; at: string; text: string }>;
  branches: { current: string | null; branches: Array<{ name: string; at: string | null; subject: string }> } | null;
  lane?: LaneView | null;
}

/** A session, in any project, whose screen shows a question or permission prompt now. */
export interface WaitingItem {
  projectId: string;
  projectName: string;
  source: string;
  sourceLabel: string;
  session: string;
  title: string;
  since: string;
  seenAt: string;
  question: string | null;
  options: Array<{ key: string; label: string }>;
  lines: string[];
}

export type BoardColumn = "todo" | "doing" | "needs" | "review" | "done";
export interface BoardCard {
  id: string;
  kind: "step" | "worktree" | "branch" | "pr" | "issue" | "problem" | "waiting";
  column: BoardColumn;
  title: string;
  who: string | null;
  meta: string[];
  detail: string | null;
  url: string | null;
  at: string | null;
}
export interface BoardView {
  at: string;
  columns: BoardColumn[];
  cards: BoardCard[];
  sources: { plan: boolean; git: boolean; github: string | null; githubError: string | null; incidents: boolean };
}

export const needsApi = {
  waiting: (signal?: AbortSignal) => request<{ items: WaitingItem[]; at: string }>("/api/direct/waiting", signal ? { signal } : {}).then((r) => r.data),
  answer: (projectId: string, body: { source: string; session: string; key?: string; text?: string }) =>
    request<void>(`/api/direct/projects/${seg(projectId)}/answer`, { method: "POST", body }).then(() => undefined),
  board: (projectId: string, signal?: AbortSignal) => request<BoardView>(`/api/direct/projects/${seg(projectId)}/board`, signal ? { signal } : {}).then((r) => r.data),
};

export const liveApi = {
  live: (projectId: string, signal?: AbortSignal) => request<LiveView>(`/api/direct/projects/${seg(projectId)}/live`, signal ? { signal } : {}).then((r) => r.data),
  chat: (projectId: string, source: string, session: string, signal?: AbortSignal) =>
    request<{ messages: ChatMessage[]; at: string }>(`/api/direct/projects/${seg(projectId)}/chat?source=${encodeURIComponent(source)}&session=${encodeURIComponent(session)}`, signal ? { signal } : {}).then((r) => r.data),
  glm: (projectId: string, round: string, signal?: AbortSignal) =>
    request<LaneScreen>(`/api/direct/projects/${seg(projectId)}/glm${round === "serve" ? "" : `?round=${encodeURIComponent(round)}`}`, signal ? { signal } : {}).then((r) => r.data),
};
