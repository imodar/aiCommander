import type {
  AddOmniRouteKeyRequest,
  OmniRouteConnection,
  OmniRouteProvidersView,
  AddSshServerRequest,
  BrowseRequest,
  BrowseResult,
  CodeActionRequest,
  CodeActionResult,
  CodeStatus,
  ImportFromWorkspaceResult,
  WorkspaceDiscovery,
  ContainerLink,
  HostKeyScan,
  ProjectContainersView,
  SshServer,
  SshServerCheck,
  SshServersView,
  Account,
  AccountsView,
  CreateAccountRequest,
  CreateMcpServerRequest,
  LoginFlow,
  McpServer,
  McpServersView,
  UpdateMcpServerRequest,
  AgentActivityItem,
  ProjectAgentsView,
  AgentDefinition,
  AgentView,
  Approval,
  ApprovalSummary,
  CreateProjectInput,
  GitHubPull,
  GitHubRepo,
  GitHubStatus,
  Message,
  OpenSessionInput,
  Project,
  ProjectGitHub,
  RuntimeAssignment,
  RuntimeHealth,
  RuntimeRegistry,
  Session,
  SetWorkspaceRequest,
  SteeringDoc,
  SteeringKind,
  SteeringView,
  WorkspaceTestResult,
  WorkspaceView,
  AgentsMode,
  CentralAgentDoc,
  CentralAgentMeta,
  CopyToCentralResult,
  ProjectTeamView,
  Task,
  TasksView,
  TeamMember,
} from "@aicommander/contracts";
import { del, get, getObserved, post, put, request, seg } from "./client";
import type { AppendMessageRequest, LoginRequest, MeResponse } from "./types";

export const api = {
  login: (body: LoginRequest) => post<void>("/api/auth/login", body),
  logout: () => post<void>("/api/auth/logout"),
  me: (signal?: AbortSignal) => get<MeResponse>("/api/auth/me", signal),

  projects: (signal?: AbortSignal) => getObserved<Project[]>("/api/projects", signal),
  project: (pid: string, signal?: AbortSignal) => getObserved<Project>(`/api/projects/${seg(pid)}`, signal),
  createProject: (body: CreateProjectInput) => post<Project>("/api/projects", body).then((r) => r.data),

  sessions: (pid: string, signal?: AbortSignal) => getObserved<Session[]>(`/api/projects/${seg(pid)}/sessions`, signal),
  session: (pid: string, sid: string, signal?: AbortSignal) =>
    getObserved<Session>(`/api/projects/${seg(pid)}/sessions/${seg(sid)}`, signal),
  openSession: (pid: string, body: OpenSessionInput) =>
    post<Session>(`/api/projects/${seg(pid)}/sessions`, body).then((r) => r.data),

  /** Owner only. open | paused | archived | closed; the store enforces what each allows. */
  setSessionStatus: (pid: string, sid: string, to: Session["status"], reason?: string) =>
    post<Session>(`/api/projects/${seg(pid)}/sessions/${seg(sid)}/status`, { to, ...(reason ? { reason } : {}) }).then((r) => r.data),

  messages: (pid: string, sid: string, signal?: AbortSignal) =>
    getObserved<Message[]>(`/api/projects/${seg(pid)}/sessions/${seg(sid)}/messages`, signal),
  /** 201 = new, 200 = idempotent duplicate of an earlier attempt with the same id. */
  appendMessage: (pid: string, sid: string, body: AppendMessageRequest) =>
    post<Message>(`/api/projects/${seg(pid)}/sessions/${seg(sid)}/messages`, body).then((r) => r.data),

  brainIndex: <T>(pid: string, signal?: AbortSignal) => getObserved<T>(`/api/projects/${seg(pid)}/brain`, signal),
  brainDoc: <T>(pid: string, docId: string, signal?: AbortSignal) =>
    getObserved<T>(`/api/projects/${seg(pid)}/brain/${seg(docId)}`, signal),

  /** Owner-only. Reads the project's workspace source read-only. */
  importBrain: (pid: string, sourceIndex = 0) => post<unknown>(`/api/projects/${seg(pid)}/brain/import`, { sourceIndex }).then((r) => r.data),

  infra: <T>(path: string, signal?: AbortSignal) => getObserved<T>(`/api/infra/${path}`, signal),

  /** Project steering: the project's operational files, kept in Commander (never in its code). */
  steering: (pid: string, signal?: AbortSignal) => getObserved<SteeringView>(`/api/projects/${seg(pid)}/steering`, signal),
  steeringDoc: (pid: string, docId: string, signal?: AbortSignal) => getObserved<SteeringDoc>(`/api/projects/${seg(pid)}/steering/${seg(docId)}`, signal),
  createSteeringDoc: (pid: string, body: { title: string; kind: Exclude<SteeringKind, "memory">; markdown?: string; shareWithAgents?: boolean }) =>
    post<SteeringDoc>(`/api/projects/${seg(pid)}/steering`, body).then((r) => r.data),
  updateSteeringDoc: (pid: string, docId: string, body: { title?: string; kind?: Exclude<SteeringKind, "memory">; markdown?: string; shareWithAgents?: boolean; ifUpdatedAt?: string }) =>
    put<SteeringDoc>(`/api/projects/${seg(pid)}/steering/${seg(docId)}`, body).then((r) => r.data),
  deleteSteeringDoc: (pid: string, docId: string) => del<void>(`/api/projects/${seg(pid)}/steering/${seg(docId)}`).then(() => undefined),

  /** Where the project's code lives and what the orchestrator may do there. */
  workspace: (pid: string, signal?: AbortSignal) => getObserved<WorkspaceView>(`/api/projects/${seg(pid)}/workspace`, signal),
  setWorkspace: (pid: string, body: SetWorkspaceRequest) => put<WorkspaceView>(`/api/projects/${seg(pid)}/workspace`, body).then((r) => r.data),
  testWorkspace: (pid: string) => post<WorkspaceTestResult>(`/api/projects/${seg(pid)}/workspace/test`).then((r) => r.data),
  /** Is the code in the work location, and clone it there (first time) or pull --ff-only. */
  codeStatus: (pid: string, signal?: AbortSignal) => get<CodeStatus>(`/api/projects/${seg(pid)}/workspace/code`, signal),
  codeAction: (pid: string, body: CodeActionRequest) => post<CodeActionResult>(`/api/projects/${seg(pid)}/workspace/code`, body).then((r) => r.data),
  /** What is already in the project's folder (read-only), and copying its steering files into Commander. */
  discoverWorkspace: (pid: string, signal?: AbortSignal) => get<WorkspaceDiscovery>(`/api/projects/${seg(pid)}/workspace/discover`, signal),
  importFromWorkspace: (pid: string, paths: string[]) => post<ImportFromWorkspaceResult>(`/api/projects/${seg(pid)}/workspace/discover/import`, { paths }).then((r) => r.data),
  /** Docker containers on every known server, with this project's links and suggestions. */
  projectContainers: (pid: string, signal?: AbortSignal) => get<ProjectContainersView>(`/api/projects/${seg(pid)}/containers`, signal),
  setProjectContainers: (pid: string, links: ContainerLink[]) => put<ProjectContainersView>(`/api/projects/${seg(pid)}/containers`, { links }).then((r) => r.data),
  /** Project servers over SSH (owner only). */
  sshServers: (signal?: AbortSignal) => get<SshServersView>("/api/servers/ssh", signal),
  createSshKey: () => post<SshServersView>("/api/servers/ssh/key").then((r) => r.data),
  scanSshHost: (destination: string, port?: number) => post<HostKeyScan>("/api/servers/ssh/scan", { destination, ...(port ? { port } : {}) }).then((r) => r.data),
  addSshServer: (body: AddSshServerRequest) => post<SshServer>("/api/servers/ssh", body).then((r) => r.data),
  removeSshServer: (id: string) => del<SshServersView>(`/api/servers/ssh/${seg(id)}`).then((r) => r.data),
  checkSshServer: (id: string) => post<SshServerCheck>(`/api/servers/ssh/${seg(id)}/check`).then((r) => r.data),
  browse: (body: BrowseRequest) => post<BrowseResult>("/api/servers/browse", body).then((r) => r.data),

  /** Agent Studio (owner only): the team, where each agent works, and its recent activity. */
  agents: (signal?: AbortSignal) => getObserved<AgentView[]>("/api/agents", signal),
  projectAgents: (projectId: string, signal?: AbortSignal) => getObserved<ProjectAgentsView>(`/api/projects/${seg(projectId)}/agents`, signal),
  agentActivity: (id: string, signal?: AbortSignal) => getObserved<AgentActivityItem[]>(`/api/agents/${seg(id)}/activity`, signal),
  createAgent: (body: { id: string; name: string; description?: string; instructions?: string }) => post<AgentDefinition>("/api/agents", body).then((r) => r.data),
  updateAgent: (id: string, body: { name?: string; description?: string; instructions?: string }) => request<AgentDefinition>(`/api/agents/${seg(id)}`, { method: "PATCH", body }).then((r) => r.data),
  deleteAgent: (id: string) => request<void>(`/api/agents/${seg(id)}`, { method: "DELETE" }).then(() => undefined),

  /** Central agents library, kept in Commander (owner only). */
  centralAgents: (signal?: AbortSignal) => getObserved<CentralAgentMeta[]>("/api/central-agents", signal),
  centralAgent: (id: string, signal?: AbortSignal) => getObserved<CentralAgentDoc>(`/api/central-agents/${seg(id)}`, signal),
  createCentralAgent: (body: { path: string; markdown: string }) => post<CentralAgentDoc>("/api/central-agents", body).then((r) => r.data),
  updateCentralAgent: (id: string, body: { path: string; markdown: string }) => put<CentralAgentDoc>(`/api/central-agents/${seg(id)}`, body).then((r) => r.data),
  deleteCentralAgent: (id: string) => del<void>(`/api/central-agents/${seg(id)}`).then(() => undefined),
  copyAgentsToCentral: (pid: string, body: { folder?: string; docIds?: string[] }) => post<CopyToCentralResult>(`/api/projects/${seg(pid)}/agents/copy-to-central`, body).then((r) => r.data),

  /** A project's team: which agents run, and its member accounts. */
  team: (pid: string, signal?: AbortSignal) => getObserved<ProjectTeamView>(`/api/projects/${seg(pid)}/team`, signal),
  setAgentsMode: (pid: string, mode: AgentsMode) => put<ProjectTeamView>(`/api/projects/${seg(pid)}/team/agents`, { mode }).then((r) => r.data),
  setMembers: (pid: string, members: TeamMember[]) => put<ProjectTeamView>(`/api/projects/${seg(pid)}/team/members`, { members }).then((r) => r.data),
  tasks: (pid: string, signal?: AbortSignal) => getObserved<TasksView>(`/api/projects/${seg(pid)}/tasks`, signal),
  createTask: (pid: string, body: { title: string; brief: string; assignee: string }) => post<Task>(`/api/projects/${seg(pid)}/tasks`, body).then((r) => r.data),
  cancelTask: (pid: string, taskId: string) => post<Task>(`/api/projects/${seg(pid)}/tasks/${seg(taskId)}/cancel`).then((r) => r.data),
  discardTask: (pid: string, taskId: string) => post<Task>(`/api/projects/${seg(pid)}/tasks/${seg(taskId)}/discard`).then((r) => r.data),
  publishTask: (pid: string, taskId: string) => post<Task>(`/api/projects/${seg(pid)}/tasks/${seg(taskId)}/publish`).then((r) => r.data),

  setAssignment: (role: string, body: { providerId: string; model: string | null }) =>
    request<unknown>(`/api/runtimes/assignments/${seg(role)}`, { method: "PUT", body }).then((r) => r.data),

  approvalSummary: (signal?: AbortSignal) => getObserved<ApprovalSummary>("/api/approvals/summary", signal),
  requestApproval: (pid: string, body: { action: string; target: string; args: Record<string, unknown>; revision?: string; risk: Approval["risk"]; reason: string }) =>
    post<Approval>(`/api/projects/${seg(pid)}/approvals`, body).then((r) => r.data),
  /** Runs an approved GitHub action (merge, comment, open PR) once. */
  executeApproval: (pid: string, aid: string) =>
    post<{ approval: Approval; outcome: "succeeded" | "failed" | "unknown"; detail: string; url?: string }>(`/api/projects/${seg(pid)}/approvals/${seg(aid)}/execute`, {}).then((r) => r.data),
  approvals: (pid: string, signal?: AbortSignal) => getObserved<Approval[]>(`/api/projects/${seg(pid)}/approvals`, signal),
  /** Owner only. argsHash must be the hash shown to the owner; a changed request is refused. */
  decideApproval: (pid: string, aid: string, decision: "approve" | "reject", argsHash: string, note?: string) =>
    post<Approval>(`/api/projects/${seg(pid)}/approvals/${seg(aid)}/decision`, { decision, argsHash, ...(note ? { note } : {}) }).then((r) => r.data),

  githubStatus: (signal?: AbortSignal) => getObserved<GitHubStatus>("/api/github/status", signal),
  githubRepos: (signal?: AbortSignal) => getObserved<GitHubRepo[]>("/api/github/repos", signal),
  githubPulls: (fullName: string, signal?: AbortSignal) => {
    const [owner = "", repo = ""] = fullName.split("/");
    return getObserved<GitHubPull[]>(`/api/github/repos/${seg(owner)}/${seg(repo)}/pulls`, signal);
  },
  projectGitHub: (pid: string, signal?: AbortSignal) => getObserved<ProjectGitHub>(`/api/projects/${seg(pid)}/github`, signal),

  runtimes: (signal?: AbortSignal) => getObserved<RuntimeRegistry>("/api/runtimes", signal),
  testRuntime: (providerId: string) => post<RuntimeHealth>(`/api/runtimes/${seg(providerId)}/test`).then((r) => r.data),
  assignRuntime: (role: string, providerId: string, model: string | null, accountId?: string) =>
    put<RuntimeAssignment>(`/api/runtimes/assignments/${seg(role)}`, { providerId, model, ...(accountId ? { accountId } : {}) }).then((r) => r.data),
  unassignRuntime: (role: string) => del<void>(`/api/runtimes/assignments/${seg(role)}`),

  /** Accounts (owner only). Secrets are sent once and never come back. */
  accounts: (signal?: AbortSignal) => getObserved<AccountsView>("/api/accounts", signal),
  createAccount: (body: CreateAccountRequest) => post<Account>("/api/accounts", body).then((r) => r.data),
  updateAccount: (id: string, body: { label?: string; secret?: string; active?: true }) => request<Account>(`/api/accounts/${seg(id)}`, { method: "PATCH", body }).then((r) => r.data),
  removeAccount: (id: string) => del<void>(`/api/accounts/${seg(id)}`),
  checkAccount: (id: string) => post<Account>(`/api/accounts/${seg(id)}/check`).then((r) => r.data),
  loginFlow: (id: string) => get<{ flow: LoginFlow | null }>(`/api/accounts/${seg(id)}/login`).then((r) => r.flow),
  startLogin: (id: string) => post<LoginFlow>(`/api/accounts/${seg(id)}/login`).then((r) => r.data),
  sendLoginCode: (id: string, code: string) => post<LoginFlow>(`/api/accounts/${seg(id)}/login/code`, { code }).then((r) => r.data),
  cancelLogin: (id: string) => del<{ flow: LoginFlow | null }>(`/api/accounts/${seg(id)}/login`).then((r) => r.data),
  logoutAccount: (id: string) => post<Account>(`/api/accounts/${seg(id)}/logout`).then((r) => r.data),
  /** Free provider keys for this server's OmniRoute (sent once, never shown again). */
  omniProviders: () => get<OmniRouteProvidersView>("/api/omniroute/providers"),
  addOmniKey: (body: AddOmniRouteKeyRequest) => post<OmniRouteConnection>("/api/omniroute/providers", body).then((r) => r.data),
  removeOmniKey: (id: string) => del<void>(`/api/omniroute/providers/${seg(id)}`),

  /** MCP servers for Commander's own agents (owner only). */
  mcpServers: (signal?: AbortSignal) => getObserved<McpServersView>("/api/mcp-servers", signal),
  createMcpServer: (body: CreateMcpServerRequest) => post<McpServer>("/api/mcp-servers", body).then((r) => r.data),
  updateMcpServer: (id: string, body: UpdateMcpServerRequest) => request<McpServer>(`/api/mcp-servers/${seg(id)}`, { method: "PATCH", body }).then((r) => r.data),
  removeMcpServer: (id: string) => del<void>(`/api/mcp-servers/${seg(id)}`),
  testMcpServer: (id: string) => post<McpServer>(`/api/mcp-servers/${seg(id)}/test`).then((r) => r.data),
};
