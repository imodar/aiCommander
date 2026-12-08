import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import cookie from "@fastify/cookie";
import { LoginRequest, type MeResponse, nowTimestamp } from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { type Advisor, type Orchestrator, Relay, type RuntimeLookup } from "@aicommander/relay";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { parseHash, verifyPassword } from "./auth/password";
import { ownerPrincipal, type Principal, type Scope, ServicePrincipals } from "./auth/principals";
import { LoginLimiter } from "./auth/ratelimit";
import { SessionStore } from "./auth/sessions";
import { projectSubagents } from "./agents/project-agents";
import { AgentRegistry } from "./agents/registry";
import { workerSubagents } from "./agents/workers";
import { BrainService } from "./brain/importer";
import type { ServerConfig } from "./config";
import { ChangeBus, ProjectFeed } from "./events/feed";
import { HttpError, toApiError } from "./http/errors";
import { registerAgents } from "./agents/routes";
import { SecurityLog, WritePause } from "./ops/security";
import { registerApiRoutes } from "./routes";
import { ApprovalService } from "./approvals/service";
import { ChatCommands } from "./team/commands";
import { registerApprovalRoutes } from "./approvals/routes";
import { OwnerEvents, registerOwnerEvents } from "./events/owner";
import { GitHubClient } from "./github/client";
import { AccountsService } from "./accounts/service";
import { registerAccountRoutes } from "./accounts/routes";
import type { SecretVault } from "./accounts/vault";
import { McpServersService } from "./mcp-servers/service";
import { registerMcpServerRoutes } from "./mcp-servers/routes";
import { registerGitHubRoutes } from "./github/routes";
import { GitHubBindings } from "./github/bindings";
import { GitHubExecutor } from "./github/executor";
import { RuntimeRegistryService, type RuntimesFile } from "./runtimes/registry";
import { registerRuntimeRoutes } from "./runtimes/routes";
import { registerSteering } from "./steering/routes";
import { SteeringService } from "./steering/service";
import { registerWorkspace } from "./workspace/routes";
import { ProjectCode } from "./workspace/code";
import { FolderBrowser } from "./servers/browse";
import { ProjectContainers } from "./servers/containers";
import { registerServers } from "./servers/routes";
import { ProjectDiscovery } from "./workspace/discover";
import { SshServers } from "./servers/ssh-servers";
import type { InfraMonitor } from "@aicommander/monitoring";
import { defaultExec, type Exec, WorkspaceService } from "./workspace/service";
import { CentralAgents } from "./team/central-agents";
import { registerTeam } from "./team/routes";
import { type MemberRunner, TaskService, TeamService } from "./team/service";
import { registerDirect } from "./direct/routes";
import { githubRepoFromUrl } from "./github/bindings";
import { type DirectSession, DirectService } from "./direct/service";
import { CHANNEL_PATH, channelHandler } from "./channel/mcp";
import { ChannelService, type MemberView, type RosterEntry } from "./channel/service";
import { CommsJournal } from "./comms/journal";
import { AgentRegistry as AgentIdentities, type AgentIdentity } from "./comms/identity";
import { Dispatcher } from "./comms/dispatcher";
import { ProjectControls } from "./comms/controls";
import { registerComms } from "./comms/routes";
import { type Runner, SecretaryService } from "./secretary/service";
import { registerSecretary } from "./secretary/routes";
import { SwitchEngine } from "./direct/switch";
import { HOOKS_PATH, hooksHandler, hooksSettings, Lifecycle } from "./channel/hooks";
import { ChannelReconciler } from "./observe/reconcile";
import { Observer } from "./observe/observer";
import { IncidentBook, thresholdsFromEnv } from "./observe/incidents";
import { registerObserve } from "./observe/routes";
import { registerTower } from "./tower/routes";
import { TowerService } from "./tower/service";
import { listProjectAgents } from "./agents/project-agents";
import { ToolAccess, toolBlockText } from "./comms/tool-access";
import { type CommHealth, commHealth } from "./comms/health";
import { DelegationStore } from "./comms/delegation";
import { CommsMirror } from "./comms/mirror";
import { PushService } from "./push/service";
import { ThresholdStore } from "./observe/thresholds";
import { registerPush } from "./push/routes";
import { mkdir, writeFile } from "node:fs/promises";
import { cliCommand } from "./runtimes/registry";
import type { AccountId, ActorRef, BrainIndex, Project, ProjectId as ProjectIdT } from "@aicommander/contracts";

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
    /** Raw login cookie value when the request was authenticated by cookie. */
    loginToken: string | null;
  }
}

export interface AppDeps {
  /** false: no background delivery loop (tests drive the dispatcher themselves). */
  commsLoop?: boolean;
  config: ServerConfig;
  store: CommanderStore;
  principals?: ServicePrincipals;
  /** Overridable for tests. */
  now?: () => number;
  sseHeartbeatMs?: number;
  /** Advisor and orchestrator runtimes. When given, owner chat to the advisor goes through the relay. */
  advisorRuntimes?: { advisor: Advisor; orchestrator: Orchestrator } | undefined;
  /** Runtime registry lookup for Agent Studio choices (provider and model per agent). */
  runtimeLookup?: RuntimeLookup | undefined;
  /** Parsed AICOMMANDER_RUNTIMES_FILE (paths only, never keys). */
  runtimesFile?: RuntimesFile;
  /** Overridable for tests: outbound fetch for GitHub and provider health checks. */
  fetch?: typeof fetch;
  /** Opened AICOMMANDER_SECRETS_DIR (main.ts); null/absent = accounts and MCP servers cannot store secrets. */
  vault?: SecretVault | null;
  /** The orchestrator's default folder and CLI path (CLAUDE_ORCHESTRATOR_WORKDIR, CLAUDE_PATH), for display and the location test. */
  orchestratorDefaults?: { workdir?: string | undefined; claudePath?: string | undefined } | undefined;
  /** Overridable for tests: how the work location test runs `claude --version` and `ssh`. */
  workspaceExec?: Exec;
  /** Overrides how a member account's task is run (tests). */
  memberRunner?: MemberRunner;
  /** Where this machine's ssh key and known_hosts are (tests); default ~/.ssh. */
  sshDir?: string;
  /** Direct mode terminal bridge overrides (tests). */
  direct?: { binaries?: { tmux?: string; docker?: string; python?: string; helperSocket?: string; helperConf?: string; helperPath?: string; sessionClaude?: string }; commanderSocket?: string };
  /** Overrides how the secretary runs its model (tests). */
  secretaryRunner?: Runner;
}

export interface AppContext {
  config: ServerConfig;
  store: CommanderStore;
  bus: ChangeBus;
  feed: ProjectFeed;
  brain: BrainService;
  /** Re-reads the project's steering files from its work location (projects without an import source). */
  brainFromWorkspace?: (project: Project, actor: ActorRef) => Promise<BrainIndex | null | undefined>;
  sessions: SessionStore;
  sseHeartbeatMs: number;
  /** Advisor relay, or null when no advisor runtimes are configured. */
  relay: Relay | null;
  ownerEvents: OwnerEvents;
  approvals: ApprovalService;
  runtimes: RuntimeRegistryService;
  accounts: AccountsService;
  mcpServers: McpServersService;
  /** A project's operational files (memory, notes, plans): kept in Commander, never in the project's code. */
  steering: SteeringService;
  /** Where each project's code lives and what the orchestrator may do there. */
  workspace: WorkspaceService;
  /** Project servers reached over SSH. */
  sshServers: SshServers;
  /** The host-bridge monitor, set by main.ts once it exists (null in tests unless set). */
  infra: InfraMonitor | null;
  /** Runs approved GitHub writes. */
  githubExec: GitHubExecutor;
  /** The GitHub client: env configuration first, else the active GitHub account. null = not connected. */
  githubClient(): Promise<GitHubClient | null>;
  /** Per-project repository and GitHub account. Project reads and writes resolve through it. */
  githubBindings: GitHubBindings;
  /** Platform security log (sign-ins, controls, backups, endpoint changes). */
  security: SecurityLog;
  /** Emergency stop for AI write actions. In-process writers must check `writePause.paused` too. */
  writePause: WritePause;
  /** /help, /status, /tasks, /doctor in a conversation: answered by Commander itself. */
  commands?: ChatCommands;
  /** Service principals, for the Security page (never their digests). */
  principals: ServicePrincipals;
  /** Last authenticated request per actor (kind:id), in this process. */
  lastSeen: Map<string, string>;
  now: () => number;
  requireScope(req: FastifyRequest, scope: Scope): Principal;
  /** Resolves the signed-in owner from a raw Cookie header without extending the session (for mounted sub-apps). */
  ownerFromCookieHeader(header: string | undefined): { id: string; displayName?: string } | null;
  /**
   * Hands matching requests, untouched (no body parsing, no Fastify auth), to a raw Node handler that
   * does its own authentication, e.g. the MCP/OAuth app. Matching is on the exact raw path.
   */
  mountRaw(match: (path: string) => boolean, handler: (req: IncomingMessage, res: ServerResponse) => void): void;
  /** Messages to native agent sessions (one dispatcher for the owner, agents and external advisors). */
  comms?: CommsContext;
  /** External MCP clients the owner connected (their active OAuth grants), when the MCP endpoint runs. */
  mcpClients?: (ownerId: string) => Array<{ clientId: string; clientName: string | undefined; scopes: string[] }>;
  /** Open incidents and rule coverage for a project (the observer), when it runs. */
  incidents?: (projectId: string) => Promise<unknown>;
}

export interface CommsContext {
  dispatcher: Dispatcher;
  agents: AgentIdentities;
  controls: ProjectControls;
  /** The logical agent behind a channel member (mapped from its source and tmux session). */
  identityOf(member: MemberView): Promise<AgentIdentity>;
  /** Refreshes agent identities from the channel members and the sessions Commander knows. */
  refreshAgents(projectId?: string): Promise<void>;
  /** What sessions report about themselves through lifecycle hooks (where installed). */
  lifecycle: Lifecycle;
  /** Communication health of an agent, from evidence (comms/health.ts). Read-only: it may start a background reading. */
  health?: (agent: AgentIdentity) => CommHealth;
  /** The owner's delegations to external advisors (comms/delegation.ts). */
  delegations?: DelegationStore;
  /** Optional audit digest of operational messages to a GitHub issue (comms/mirror.ts). */
  mirror?: CommsMirror;
}

const BODY_LIMIT = 256 * 1024;
// "/*" is the static frontend (registered only when a web build is configured); it never serves /api/.
const PUBLIC_ROUTES = new Set(["GET /api/health", "POST /api/auth/login", "GET /*", "HEAD /*"]);

function sha(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha(a), sha(b));
}

export async function buildApp(deps: AppDeps): Promise<{ app: FastifyInstance; ctx: AppContext }> {
  const { config, store } = deps;
  const now = deps.now ?? Date.now;
  const principals = deps.principals ?? ServicePrincipals.empty();
  const ownerHash = parseHash(config.owner.passwordHash);
  const sessions = new SessionStore(config.sessionIdleMs, config.sessionAbsoluteMs, now);
  const limiter = new LoginLimiter(5, 15 * 60_000, now);
  // Caps concurrent scrypt work instead of a global lockout the owner could be locked out by.
  const MAX_LOGINS_IN_FLIGHT = 4;
  let loginsInFlight = 0;
  const cookieName = config.secureCookies ? "__Host-aic_session" : "aic_session";
  const ownerActor = { kind: "owner" as const, id: "owner", displayName: config.owner.displayName };

  const app = Fastify({
    bodyLimit: BODY_LIMIT,
    trustProxy: typeof config.trustProxy === "number" ? ((_addr: string, hop: number) => hop < (config.trustProxy as number)) : config.trustProxy,
    logger: { level: process.env.AICOMMANDER_LOG_LEVEL ?? "info", redact: ["req.headers.authorization", "req.headers.cookie", 'req.headers["x-csrf-token"]'] },
  });
  // Only JSON bodies: text/plain and form bodies are how cross-site forms forge requests.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: BODY_LIMIT }, (_req, body, done) => {
    try {
      done(null, body === "" ? undefined : JSON.parse(body as string));
    } catch {
      done(new HttpError(400, "invalid_input", "body is not valid JSON"), undefined);
    }
  });
  await app.register(cookie);

  const security = new SecurityLog(store, now);
  const writePause = await WritePause.load(store);
  const lastSeen = new Map<string, string>();
  const audit = (e: Parameters<SecurityLog["record"]>[0]) =>
    security.record(e).catch((err: unknown) => app.log.error({ err }, "security log write failed"));

  app.decorateRequest("principal", null);
  app.decorateRequest("loginToken", null);

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-frame-options", "DENY");
    // The static frontend sets its own, stricter-for-pages CSP; API responses get "none".
    if (!reply.hasHeader("content-security-policy")) reply.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
    reply.header("cross-origin-resource-policy", "same-origin");
    if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
  });

  app.setErrorHandler((err, req, reply) => {
    const r = toApiError(err);
    if (r.log) req.log.error({ err }, "request failed");
    for (const [k, v] of Object.entries(r.headers)) reply.header(k, v);
    void reply.status(r.status).send(r.body);
  });
  app.setNotFoundHandler((_req, reply) => {
    void reply.status(404).send({ error: { code: "not_found", message: "no such route", retryable: false } });
  });

  /** Browsers send Origin on cross-origin and on same-origin non-GET requests; Sec-Fetch-Site on all modern ones. */
  const checkOrigin = (req: FastifyRequest) => {
    const origin = req.headers.origin;
    if (origin !== undefined && !config.allowedOrigins.includes(origin)) throw new HttpError(403, "forbidden", "origin not allowed");
    const site = req.headers["sec-fetch-site"];
    if (site === "cross-site" || (site === "same-site" && origin === undefined)) throw new HttpError(403, "forbidden", "cross-site request refused");
  };

  const rawMounts: Array<{ match: (path: string) => boolean; handler: (req: IncomingMessage, res: ServerResponse) => void }> = [];
  app.addHook("onRequest", async (req, reply) => {
    const rawPath = req.raw.url?.split("?")[0] ?? "";
    const mount = rawMounts.find((m) => m.match(rawPath));
    if (!mount) return;
    reply.hijack();
    mount.handler(req.raw, reply.raw);
  });

  app.addHook("onRequest", async (req, reply) => {
    if (reply.sent) return; // handled by a raw mount
    const routeKey = `${req.method} ${req.routeOptions.url ?? req.url.split("?")[0]}`;
    // Every request is authenticated unless its *matched route* is public. Do not test the raw
    // URL: the router percent-decodes paths, so "/%61pi/..." would slip past a prefix check.
    if (PUBLIC_ROUTES.has(routeKey)) return;
    const authz = req.headers.authorization;
    if (authz !== undefined) {
      const m = /^Bearer ([\x21-\x7e]{1,200})$/.exec(authz);
      const p = m ? principals.authenticate(m[1]!) : null;
      if (!p) throw new HttpError(401, "unauthorized", "invalid bearer token");
      req.principal = p;
      lastSeen.set(`${p.actor.kind}:${p.actor.id}`, nowTimestamp(new Date(now())));
      // Emergency pause: every token-authenticated write stops; reads continue.
      if (writePause.paused && req.method !== "GET" && req.method !== "HEAD") {
        await security
          .recordThrottled(`refused:${p.actor.id}`, 60_000, { type: "control.write_refused", outcome: "refused", actor: p.actor, ip: req.ip, detail: `${req.method} ${req.routeOptions.url ?? "?"}` })
          .catch((err: unknown) => req.log.error({ err }, "security log write failed"));
        throw new HttpError(423, "unavailable", "AI write actions are paused by the owner", true);
      }
      return;
    }
    const token = req.cookies[cookieName];
    const s = token ? sessions.touch(token) : null;
    if (!s || !token) throw new HttpError(401, "unauthorized", "sign in required");
    req.principal = ownerPrincipal(s.actor);
    req.loginToken = token;
    lastSeen.set(`${s.actor.kind}:${s.actor.id}`, nowTimestamp(new Date(now())));
    if (req.method !== "GET" && req.method !== "HEAD") {
      checkOrigin(req);
      const sent = req.headers["x-csrf-token"];
      if (typeof sent !== "string" || !safeEqual(sent, s.csrfToken)) throw new HttpError(403, "forbidden", "missing or invalid CSRF token");
    }
  });

  const requireScope = (req: FastifyRequest, scope: Scope): Principal => {
    const p = req.principal;
    if (!p) throw new HttpError(401, "unauthorized", "sign in required");
    if (!p.scopes.has(scope)) throw new HttpError(403, "forbidden", `requires ${scope} scope`);
    return p;
  };

  // ---- public -------------------------------------------------------------

  app.get("/api/health", async () => ({ status: "ok" }));

  app.post("/api/auth/login", async (req, reply: FastifyReply) => {
    checkOrigin(req);
    const key = req.ip;
    const body = LoginRequest.parse(req.body);
    if (loginsInFlight >= MAX_LOGINS_IN_FLIGHT) throw new HttpError(429, "unavailable", "sign-in busy, retry shortly", true, { "retry-after": "1" });
    const wait = limiter.reserve(key);
    if (wait > 0) {
      await security.recordThrottled(`limited:${key}`, 60_000, { type: "auth.rate_limited", outcome: "refused", ip: key }).catch((err: unknown) => req.log.error({ err }, "security log write failed"));
    }
    if (wait > 0) throw new HttpError(429, "unavailable", "too many failed sign-in attempts", true, { "retry-after": String(wait) });
    loginsInFlight++;
    let passwordOk: boolean;
    try {
      // Always run scrypt so a wrong username costs the same as a wrong password.
      passwordOk = await verifyPassword(body.password, ownerHash);
    } finally {
      loginsInFlight--;
    }
    const userOk = safeEqual(body.username, config.owner.username);
    if (!passwordOk || !userOk) {
      req.log.warn({ ip: key }, "sign-in failed");
      await audit({ type: "auth.sign_in_failed", outcome: "failed", ip: key });
      throw new HttpError(401, "unauthorized", "invalid username or password");
    }
    limiter.succeed(key);
    const { token } = sessions.create(ownerActor);
    void reply.setCookie(cookieName, token, {
      httpOnly: true,
      secure: config.secureCookies,
      sameSite: "strict",
      path: "/",
      maxAge: Math.floor(config.sessionAbsoluteMs / 1000),
    });
    req.log.info("owner signed in");
    await audit({ type: "auth.sign_in", outcome: "succeeded", actor: ownerActor, ip: key });
    return reply.status(204).send();
  });

  // ---- authenticated --------------------------------------------------------

  app.post("/api/auth/logout", async (req, reply) => {
    if (req.loginToken) sessions.destroy(req.loginToken);
    if (req.principal) await audit({ type: "auth.sign_out", outcome: "succeeded", actor: req.principal.actor, ip: req.ip });
    void reply.clearCookie(cookieName, { path: "/", secure: config.secureCookies, httpOnly: true, sameSite: "strict" });
    return reply.status(204).send();
  });

  app.get("/api/auth/me", async (req): Promise<MeResponse> => {
    if (!req.loginToken) throw new HttpError(400, "invalid_input", "/api/auth/me is for browser sessions");
    const s = sessions.peek(req.loginToken);
    if (!s) throw new HttpError(401, "unauthorized", "sign in required");
    return { actor: s.actor, csrfToken: s.csrfToken, expiresAt: nowTimestamp(new Date(s.expiresAt)) };
  });

  const bus = new ChangeBus();
  // The orchestrator may delegate to the project's own agents (read from its last import), each on its chosen model.
  const late: { brain?: BrainService; team?: TeamService; tasks?: TaskService } = {};
  const central = new CentralAgents(store);
  const agentRegistry = AgentRegistry.forDataRoot(config.dataRoot);
  const steering = new SteeringService(store, (pid) => bus.notify(pid));
  const workspace = new WorkspaceService(store, {
    roots: [...new Set([...(config.workspaceRoots ?? []), ...config.importRoots])],
    writesEnabled: config.orchestratorWrites ?? false,
    defaultWorkdir: deps.orchestratorDefaults?.workdir ?? null,
    claudePath: deps.orchestratorDefaults?.claudePath,
    paused: () => writePause.paused,
    onChange: (pid) => bus.notify(pid),
    now,
    ...(deps.workspaceExec ? { exec: deps.workspaceExec } : {}),
  });
  const sshServers = await SshServers.load(store, deps.workspaceExec ?? defaultExec, { sshDir: deps.sshDir });
  const relay = deps.advisorRuntimes
    ? new Relay(notifyingStore(store, bus), deps.advisorRuntimes.advisor, deps.advisorRuntimes.orchestrator, {
        // Whom the orchestrator may delegate to: the owner's own team members, then the project's agents
        // (a project agent wins a name clash: it belongs to the project being worked on).
        // Exactly the place the owner chose for this project: none, the central library (with the team
        // members), or the project's own files. Before a choice: team members, then the project's agents.
        projectAgents: async (pid) =>
          late.team
            ? late.team.subagentsFor(pid)
            : {
                ...(await workerSubagents(agentRegistry, deps.runtimeLookup).catch(() => ({}))),
                ...(late.brain ? await projectSubagents(late.brain, deps.runtimeLookup, pid) : {}),
              },
        // Member accounts: the orchestrator assigns tasks by name, Commander runs them on those accounts.
        tasks: {
          briefFor: async (pid) => (late.tasks ? late.tasks.briefFor(pid) : { text: "", reportIds: [] }),
          markReported: async (pid, ids) => void (await late.tasks?.markReported(pid, ids)),
          fromOrchestrator: async (pid, sid, corr, text) => (late.tasks ? late.tasks.fromOrchestrator(pid, sid, corr, text) : { text }),
        },
        // The project's own work location; a broken one fails the request instead of falling back.
        workspaceFor: (pid) => workspace.resolve(pid),
        steering: {
          contextFor: async (pid) => {
            const c = await steering.agentContext(pid);
            return { text: c.text, fingerprint: c.fingerprint };
          },
          remember: async (pid, note, by) => {
            const kept = await steering.remember(pid, note, by);
            // What an agent adds to the project memory is on the security record, not only in the chat.
            if (kept) await audit({ type: "steering.changed", outcome: "succeeded", actor: { kind: "agent", id: by.slice(0, 60) }, projectId: pid, detail: `agent note saved: ${note.replace(/\s+/g, " ").slice(0, 300)}` });
            return kept;
          },
        },
      })
    : null;
  if (relay) {
    // Hops interrupted by a previous crash or restart become "unknown" and are never re-sent.
    for (const project of await store.listProjects()) {
      for (const session of await store.listSessions(project.id)) {
        if (session.status === "closed") continue;
        const changed = await relay.reconcile(project.id, session.id);
        if (changed.length) bus.notify(project.id);
      }
    }
  }
  const ownerEvents = new OwnerEvents();
  const approvals = new ApprovalService(store, (event, fields) => app.log.info({ audit: event, ...fields }, "approval audit"), deps.now);
  const fetchOpt = deps.fetch ? { fetch: deps.fetch } : {};
  const runtimesFile = deps.runtimesFile ?? { providers: {}, mcpCommands: [] };
  const accounts = new AccountsService(store, deps.vault ?? null, runtimesFile, {
    ...fetchOpt,
    githubApiUrl: config.githubApiUrl,
    onChange: (what) => ownerEvents.emit(what === "github" ? { type: "github.changed" } : { type: "accounts.changed" }),
  });
  const runtimes = new RuntimeRegistryService(store, runtimesFile, fetchOpt);
  runtimes.useAccounts(accounts);
  const envGitHub = config.github ? new GitHubClient(config.github, fetchOpt) : null;
  let accountGitHub: { key: string; client: GitHubClient } | null = null;
  const githubClient = async (): Promise<GitHubClient | null> => {
    if (envGitHub) return envGitHub;
    const active = await accounts.activeGitHub();
    if (!active) return null;
    const key = `${active.id}:${active.updatedAt}`;
    if (accountGitHub?.key !== key) {
      accountGitHub = { key, client: new GitHubClient({ mode: "token", apiUrl: config.githubApiUrl, tokenSource: () => accounts.secretOf(active.id) }, fetchOpt) };
    }
    return accountGitHub.client;
  };
  const githubBindings = new GitHubBindings(store, accounts, githubClient, (tokenSource) => new GitHubClient({ mode: "token", apiUrl: config.githubApiUrl, tokenSource }, fetchOpt));
  githubBindings.defaultLabel = async () => {
    if (config.github) return config.github.mode === "app" ? `GitHub App (installation ${config.github.installationId}) from commander.env` : "token file AICOMMANDER_GITHUB_TOKEN_FILE from commander.env";
    const active = await accounts.activeGitHub();
    return active ? ((await accounts.githubAccount(active.id))?.label ?? null) : null;
  };
  app.addHook("preClose", async () => accounts.close());
  const ctx: AppContext = {
    relay,
    config,
    store,
    bus,
    feed: new ProjectFeed(store),
    brain: (late.brain = new BrainService(store, config.importRoots)),
    sessions,
    sseHeartbeatMs: deps.sseHeartbeatMs ?? 15_000,
    ownerEvents,
    approvals,
    steering,
    workspace,
    sshServers,
    infra: null,
    githubExec: new GitHubExecutor(approvals, (project) => githubBindings.resolve(project), config.githubWrites),
    githubBindings,
    runtimes,
    accounts,
    mcpServers: new McpServersService(store, deps.vault ?? null, runtimesFile.mcpCommands ?? [], { ...fetchOpt, onChange: () => ownerEvents.emit({ type: "mcp.changed" }) }),
    githubClient,
    security,
    writePause,
    principals,
    lastSeen,
    now,
    requireScope,
    ownerFromCookieHeader: (header) => {
      if (!header) return null;
      const token = app.parseCookie(header)[cookieName];
      const s = token ? sessions.peek(token) : null;
      return s ? { id: s.actor.id, ...(s.actor.displayName ? { displayName: s.actor.displayName } : {}) } : null;
    },
    mountRaw: (match, handler) => void rawMounts.push({ match, handler }),
  };
  late.team = new TeamService({ store, central, brain: () => late.brain, registry: agentRegistry, lookup: deps.runtimeLookup, accounts, onChange: (pid) => bus.notify(pid) });
  late.tasks = new TaskService({
    store,
    team: late.team,
    accounts,
    workspace,
    steering: async (pid) => (await steering.agentContext(pid)).text,
    claudePath: deps.orchestratorDefaults?.claudePath,
    defaultWorkdir: deps.orchestratorDefaults?.workdir ?? null,
    onChange: (pid) => bus.notify(pid),
    audit: async (e) => void (await audit({ ...e, actor: { kind: "service", id: "service:tasks", displayName: "Commander tasks" } })),
    ...(deps.memberRunner ? { runner: deps.memberRunner } : {}),
    ...(config.maxParallelTasks ? { maxRunning: config.maxParallelTasks } : {}),
  });
  writePause.onChange = (paused) => void (paused && late.tasks?.stopAll());
  ctx.commands = new ChatCommands({ team: late.team, tasks: late.tasks, workspace, paused: () => writePause.paused });
  await late.tasks.recover();
  registerApiRoutes(app, ctx);
  registerTeam(app, ctx, { central, team: late.team, tasks: late.tasks });
  registerAgents(app, ctx, { runtimes: deps.advisorRuntimes, lookup: deps.runtimeLookup, registry: agentRegistry });
  registerApprovalRoutes(app, ctx);
  registerGitHubRoutes(app, ctx);
  registerRuntimeRoutes(app, ctx);
  registerOwnerEvents(app, ctx);
  registerAccountRoutes(app, ctx);
  registerMcpServerRoutes(app, ctx);
  // A project whose work folder is a GitHub checkout uses that repository unless one is chosen.
  const folderRepoCache = new Map<string, { at: number; repo: string | null }>();
  githubBindings.folderRepo = async (pid) => {
    const hit = folderRepoCache.get(pid);
    if (hit && Date.now() - hit.at < 60_000) return hit.repo;
    const r = await workspace.resolve(pid).catch(() => null);
    let repo: string | null = null;
    if (r && !("error" in r) && r.workspace.kind === "local") {
      const url = await new Promise<string>((res) =>
        execFile("git", ["-c", "safe.directory=*", "-C", r.workspace.path, "config", "--get", "remote.origin.url"], { timeout: 5000 }, (_e, out) => res(String(out ?? "").trim())),
      );
      repo = githubRepoFromUrl(url);
    }
    folderRepoCache.set(pid, { at: Date.now(), repo });
    return repo;
  };
  const repoOfProject = async (project: Parameters<typeof githubBindings.view>[0]) => (await githubBindings.view(project)).effective?.repo ?? null;
  const projectContainers = new ProjectContainers(store, workspace, sshServers, () => ctx.infra, repoOfProject, (pid) => {
    bus.notify(pid);
    // Linked containers changed: the project screen searches them for sessions again.
    direct?.refreshAuto(); // every project: a link by name moves a helper-allowed container to its project
  });
  // Every agent is told which repository and which place this project works on.
  steering.facts = async (pid) => {
    const project = await store.getProject(pid);
    if (!project) return [];
    const out: string[] = [];
    const gh = await ctx.githubBindings.view(project).catch(() => null);
    if (gh?.effective) out.push(`GitHub repository: ${gh.effective.repo}`);
    const ws = await workspace.view(pid).catch(() => null);
    if (ws && ws.effective.source === "project") out.push(`Work location: ${ws.effective.summary} (${ws.effective.access === "write" ? "work mode: edits and the allowed commands" : "read-only"})`);
    // The project's own CLAUDE.md/AGENTS.md are imported for the owner to see, but the orchestrator runs with no
    // settings sources, so Claude Code does not load them: point it at them in its own working folder.
    const brainIndex = await ctx.brain.getIndex(pid).catch(() => null);
    const own = (brainIndex?.documents ?? []).filter((d) => d.kind === "root-instructions" && !d.path.includes("/")).map((d) => d.path);
    if (own.length && ws?.effective.source === "project") out.push(`The project's own instructions are in ${own.join(" and ")} at the root of the work folder. They are not loaded for you automatically: read them there before you answer about, or act on, the project's rules, agents or workflow.`);
    const linked = await projectContainers.links(pid).catch(() => null);
    if (linked?.links.length) {
      const name = (src: string) => (src.startsWith("ssh:") ? (sshServers.get(src.slice(4))?.displayName ?? src) : src);
      out.push(`Docker containers of this project: ${linked.links.map((l) => `${l.kind === "stack" ? "Compose project" : "container"} ${l.name} on ${name(l.source)}`).join("; ").slice(0, 600)}`);
    }
    return out;
  };
  // Agent channel: native sessions reach Commander and each other over MCP (no model call).
  let direct: DirectService | null = null;
  // One dispatcher for every message to a native session (comms/): persisted first, acknowledged by the receiver.
  const commsJournal = await CommsJournal.open(store.files);
  const agentRegistry2 = await AgentIdentities.load(store.files);
  const controls = await ProjectControls.load(store.files);
  let channelRef: ChannelService | null = null;
  const identityOf = async (m: MemberView): Promise<AgentIdentity> => {
    const kind = direct?.sourceInfo(m.source)?.kind ?? "unknown";
    const native = direct?.nativeRecord(m.projectId, m.source, m.session) ?? null;
    const own = m.source === "commander" ? (direct?.directByName(m.session) ?? null) : null;
    return agentRegistry2.observe({
      projectId: m.projectId,
      name: m.name,
      origin: m.source === "commander" ? "direct" : "native",
      source: m.source,
      session: m.session,
      ...(own ? { directSessionId: own.id } : {}),
      host: { kind, ...(native?.path ? { workdir: native.path } : own ? { workdir: own.workdir } : {}) },
      nativeSessionId: own?.nativeSessionId ?? native?.resumeId ?? null,
      account: own ? own.accountId : native ? (native.config ?? null) : null,
      channelMemberId: m.id,
    });
  };
  // Owner notifications on a phone or desktop (push/): an answer to the owner or an advisor, a stuck message.
  const pushOrigin = config.mcp?.publicBaseUrl.origin ?? config.allowedOrigins.find((o) => o.startsWith("https://")) ?? null;
  const push = await PushService.load({ files: store.files, vault: deps.vault ?? null, origin: pushOrigin, log: (m) => app.log.warn(m) });
    // Whether a session's agent definition (--agent X) hides its commander inbox tools (comms/tool-access.ts).
  const toolAccess = new ToolAccess({
    probe: async (a) => {
      const snap = direct ? await direct.snapshot(a.projectId, a.source, a.session) : null;
      return snap ? { argv: snap.argv, startedAt: snap.startedAt } : null;
    },
    definitions: async (pid) => (await listProjectAgents(ctx.brain, deps.runtimeLookup, pid)).view.agents.map((d) => ({ name: d.name, path: d.path, tools: d.tools })),
  });
  const dispatcher = new Dispatcher({
    journal: commsJournal,
    agents: agentRegistry2,
    transport: {
      observe: (a) => direct!.paneObserve(a.source, a.session),
      paste: (a, text) => direct!.pasteText(a.source, a.session, text),
      enter: (a) => direct!.pressEnter(a.source, a.session),
    },
    policy: {
      paused: () => writePause.paused,
      projectStatus: async (pid) => (await store.getProject(pid as ProjectIdT))?.status ?? null,
      control: (pid) => controls.state(pid),
    },
    // The receiver can read its inbox only through its Agent Channel membership.
    canReceive: (a) => !!channelRef?.list(a.projectId).some((m) => m.source === a.source && m.session === a.session),
    onReplied: (original, reply) => {
      // Only answers to a person (the owner) or an advisor: agent-to-agent traffic is not the owner's to read.
      if (original.from.kind !== "owner" && original.from.kind !== "advisor") return;
      push.notify({ title: `${reply.from.name} answered ${original.from.kind === "owner" ? "you" : original.from.name}`, body: original.from.kind === "advisor" ? `Ask ${original.from.name} to check its messages, or open Commander.` : "Open Commander to read it.", url: `/p/${encodeURIComponent(original.projectId)}/work` });
    },
    inboxBlocked: (a) => {
      const b = toolAccess.peek(a);
      return b ? toolBlockText(a.name, b) : null;
    },
    mirror: (m) => channelRef!.mirror(m),
    notify: (pid) => bus.notify(pid as ProjectIdT),
  });
  const refreshAgents = async (projectId?: string) => {
    if (!channelRef) return;
    for (const p of projectId ? [projectId] : (await store.listProjects()).map((x) => x.id)) {
      for (const m of channelRef.list(p)) await identityOf(m).catch(() => undefined);
    }
  };
  const lifecycle = new Lifecycle();
  const health = (a: AgentIdentity): CommHealth => {
    const m = channelRef?.byTarget(a.projectId, a.source, a.session) ?? null;
    return commHealth({
      agent: a,
      connected: !!m,
      lastCallAt: m ? (channelRef?.lastCall(m.id)?.at ?? null) : null,
      // The later of the process's start (from its age) and the runtime's own SessionStart report.
      runtimeStartedAt: [toolAccess.startedAt(a), lifecycle.get(a.agentId)?.sessionStartedAt ?? null].filter((x): x is string => !!x).sort().at(-1) ?? null,
      block: toolAccess.peek(a),
      messages: dispatcher.list({ agentId: a.agentId }),
      maxWakes: 3,
    });
  };
  const delegations = await DelegationStore.load(store.files);
  // Optional audit mirror of operational messages to a GitHub issue the owner picks (never on the delivery path).
  const mirror = await CommsMirror.load({
    files: store.files,
    writesAllowed: () => config.githubWrites && !writePause.paused,
    messages: (pid) => dispatcher.list({ projectId: pid }),
    github: async (pid) => {
      const project = await store.getProject(pid as ProjectIdT);
      const r = project ? await githubBindings.resolve(project) : null;
      if (!r?.client) return null;
      const [owner, repo] = r.repo.split("/");
      const client = r.client;
      return {
        repo: r.repo,
        comment: async (issue, body) => {
          const w = await client.write("POST", `/repos/${owner}/${repo}/issues/${issue}/comments`, { body });
          return { ok: typeof w.status === "number" && w.status >= 200 && w.status < 300, status: String(w.status) };
        },
      };
    },
  });
  {
    const t = setInterval(() => void mirror.tick().catch((err: unknown) => app.log.warn({ err }, "comms mirror failed")), 5 * 60_000);
    t.unref();
    app.addHook("onClose", async () => clearInterval(t));
  }
  ctx.comms = { dispatcher, agents: agentRegistry2, controls, identityOf, refreshAgents, lifecycle, health, delegations, mirror };
  const channel = await ChannelService.load({
    store,
    comms: { dispatcher, identity: identityOf },
    paused: () => writePause.paused,
    notify: (pid) => bus.notify(pid),
    roster: async (pid) => {
      const out: RosterEntry[] = [];
      for (const a of await agentRegistry.list()) {
        const how =
          a.roleClass === "advisor"
            ? "Not a live session: Commander runs it for each message the owner sends in Advisor or Collaboration mode. Sessions cannot call it; the owner chooses when it is used."
            : a.roleClass === "orchestrator"
              ? "Not a live session: Commander runs it for advisor requests (Collaboration mode) and team tasks. Ask the owner to send it work, or post_note for the owner."
              : "A team member the orchestrator delegates to during Commander runs. Not a live session.";
        out.push({ name: a.id, kind: "team", what: `${a.name} (Commander team, ${a.roleClass})${a.description ? `: ${a.description.slice(0, 160)}` : ""}`, state: "ready", howToReach: how });
      }
      const { view } = await listProjectAgents(ctx.brain, deps.runtimeLookup, pid).catch(() => ({ view: { agents: [] as Array<{ subagent: string; name: string; path: string; description: string; declaredModel: string | null }> } }));
      for (const a of view.agents) {
        out.push({
          name: a.subagent,
          kind: "project-agent",
          what: `${a.path}${a.description ? `: ${a.description.replace(/\s+/g, " ").slice(0, 160)}` : ""}`,
          state: "definition file (runs only when started as a subagent)",
          howToReach: "A subagent definition, not a running agent. If you run in the project folder, start it with your own Agent tool. Commander's orchestrator can also delegate to it.",
        });
      }
      const v = await direct!.view(pid).catch(() => ({ sources: [] as Awaited<ReturnType<DirectService["view"]>>["sources"] }));
      for (const src of v.sources) {
        if (src.state !== "ok") {
          out.push({ name: `${src.id}/*`, kind: "session", what: `Session source ${src.label}`, state: `unreachable: ${src.error ?? "error"}`, howToReach: "Commander cannot list this source; the owner fixes it in the Direct panel." });
          continue;
        }
        for (const t of src.sessions) {
          if (channel.byTarget(pid, src.id, t.name)) continue;
          const running = t.direct ? t.direct.running : true;
          out.push({
            name: `${src.id}/${t.name}`,
            kind: "session",
            what: `${t.direct ? `"${t.direct.title}" started from Commander` : `tmux session in ${src.label}`} (${t.claude ? "Claude Code" : t.command || "shell"})`,
            state: running ? "running, not connected" : "stopped, not connected",
            howToReach: src.kind === "commander" ? "Connects automatically the next time Commander starts it (it was started before the agent channel existed)." : "Not connected yet: Commander connects it from the project screen (or the owner presses Connect there); its tools load after it restarts.",
          });
        }
      }
      return out;
    },
  });
  channelRef = channel;
  registerComms(app, ctx, { dispatcher, agents: agentRegistry2, controls, refresh: refreshAgents });
  // Delivery runs in the server, not in a browser: pending messages are retried every few seconds.
  if (deps.commsLoop !== false) {
    dispatcher.start(Number(process.env.AICOMMANDER_COMMS_INTERVAL_MS ?? 5000));
    app.addHook("onClose", async () => dispatcher.stop());
  }
  const localChannelUrl = `http://${config.host.includes(":") ? `[${config.host}]` : config.host}:${config.port}${CHANNEL_PATH}`;
  const channelUrls = [localChannelUrl, ...config.allowedOrigins.filter((o) => !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|$)/.test(o)).map((o) => `${o}${CHANNEL_PATH}`)];
  const channelConfig = async (rec: DirectSession): Promise<string> => {
    const base = rec.title.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "").slice(0, 30);
    const taken = channel.list(rec.projectId).some((m) => m.name === base && !(m.source === "commander" && m.session === rec.name));
    const name = base && !taken ? base : rec.name;
    const { token } = await channel.connect({ projectId: rec.projectId, name, source: "commander", session: rec.name });
    const dir = store.files.root.join("system", "direct", "mcp");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = `${dir}/${rec.id}.json`;
    const body = { mcpServers: { commander: { type: "http", url: localChannelUrl, headers: { Authorization: `Bearer ${token}` } } } };
    await writeFile(file, JSON.stringify(body, null, 2), { mode: 0o600 });
    // The same token reports the session's lifecycle (hooks), written next to it for --settings.
    hookTokens.set(rec.id, token);
    return file;
  };
  const hookTokens = new Map<string, string>();
  const hooksConfig = async (rec: DirectSession): Promise<string | null> => {
    const token = hookTokens.get(rec.id);
    hookTokens.delete(rec.id);
    // Off unless the server asks for them: a hook runs on every prompt and tool call, so typing into the
    // session would wait on Commander (the owner's rule: plain Claude Code when typing directly).
    if (!token || process.env.AICOMMANDER_DIRECT_HOOKS !== "1") return null;
    const file = store.files.root.join("system", "direct", "mcp", `${rec.id}.hooks.json`);
    await writeFile(file, JSON.stringify(hooksSettings(localChannelUrl.replace(/\/mcp$/, "/hooks"), token), null, 2), { mode: 0o600 });
    return file;
  };
  // The project's memory for its native sessions: kept in Commander, so it stays when an account changes.
  const channelMemory = {
    // An agent asking for its memory gets more than the short block put in front of a relayed turn.
    read: async (pid: ProjectIdT) => (await steering.agentContext(pid, { docChars: 40_000, totalChars: 100_000 })).text,
    save: async (pid: ProjectIdT, note: string, by: string) => {
      const kept = await steering.remember(pid, note, by);
      if (kept) await audit({ type: "steering.changed", outcome: "succeeded", actor: { kind: "agent", id: by.slice(0, 60) }, projectId: pid, detail: `agent note saved: ${note.replace(/\s+/g, " ").slice(0, 300)}` }).catch(() => undefined);
      return kept;
    },
    forget: async (pid: ProjectIdT, note: string, by: string) => {
      const removed = await steering.forget(pid, note, by);
      if (removed) await audit({ type: "steering.changed", outcome: "succeeded", actor: { kind: "agent", id: by.slice(0, 60) }, projectId: pid, detail: `agent note removed: ${note.replace(/\s+/g, " ").slice(0, 300)}` }).catch(() => undefined);
      return removed;
    },
  };
  ctx.mountRaw((p) => p === CHANNEL_PATH, channelHandler(channel, store, undefined, channelMemory));
  ctx.mountRaw((p) => p === HOOKS_PATH, hooksHandler({ channel, identity: identityOf, dispatcher, lifecycle, notify: (pid) => bus.notify(pid as ProjectIdT), control: (pid) => controls.state(pid), controlReason: (pid) => controls.get(pid)?.reason }));

  // Direct mode: the owner types into native Claude Code sessions; Commander is only the terminal.
  direct = await DirectService.load({
    store,
    claudePath: async () => deps.orchestratorDefaults?.claudePath ?? (await cliCommand("claude-code", runtimesFile)),
    accountEnv: async (id) => {
      const a = await accounts.get(id as AccountId);
      if (a.kind !== "claude-cli") throw new HttpError(409, "conflict", "that account is not a Claude Code account");
      const env = await accounts.envFor("claude-code", a.id);
      return { configDir: env.CLAUDE_CONFIG_DIR ?? null, label: a.label };
    },
    workdirFor: async (pid: ProjectIdT) => {
      const r = await workspace.resolve(pid).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
      if (!r) return { reason: "Set this project's work location (a folder on this server) first." };
      if ("error" in r) return { reason: r.error };
      if (r.workspace.kind !== "local") return { reason: "This project works over SSH. Starting Claude Code there from Commander is not built yet; add that server's tmux as a session source instead." };
      return { path: r.workspace.path };
    },
    paused: () => writePause.paused,
    linkedContainers: async (pid: ProjectIdT) => {
      const l = await projectContainers.links(pid).catch(() => null);
      const out = (l?.links ?? []).filter((x) => x.kind === "container").map((x) => ({ name: x.name, explicit: true }));
      // Members of a linked stack or labelled containers: searched, but shown only when they run tmux sessions.
      const project = await store.getProject(pid);
      const v = project ? await projectContainers.view(project).catch(() => null) : null;
      for (const c of v?.containers ?? []) if (c.linked && !out.some((o) => o.name === c.name)) out.push({ name: c.name, explicit: false });
      return out;
    },
    linkedElsewhere: async (pid: ProjectIdT) => {
      const names = new Set<string>();
      for (const other of await store.listProjects()) {
        if (other.id === pid) continue;
        const l = await projectContainers.links(other.id).catch(() => null);
        for (const x of l?.links ?? []) if (x.kind === "container") names.add(x.name);
      }
      return names;
    },
    ...(["direct", "sudo", "helper"].includes(process.env.AICOMMANDER_DIRECT_DOCKER ?? "") ? { autoDocker: { mode: process.env.AICOMMANDER_DIRECT_DOCKER as "direct" | "sudo" | "helper" } } : {}),
    ...(process.env.AICOMMANDER_DIRECT_USERS ? { probeUsers: process.env.AICOMMANDER_DIRECT_USERS.split(",").map((u) => u.trim()).filter(Boolean) } : {}),
    channelConfig,
    hooksConfig,
    onEnded: (rec) => channel.forget("commander", rec.name),
    // Commander's lifecycle hooks for a native session (on per session by the owner): a fresh connection
    // (rotated token, written to the session's 0600 token file) right before it starts with them.
    nativeHooks: {
      url: (source) => urlFor(source)?.replace(/\/mcp$/, "/hooks") ?? null,
      member: (pid, source, name) => !!channel.byTarget(pid as ProjectIdT, source, name),
      prepare: async (pid, source, name, config, folder) => {
        const m = channel.byTarget(pid, source, name);
        const url = urlFor(source);
        if (!m) return { ok: false as const, reason: "it is not connected to the Agent Channel yet" };
        if (!url) return { ok: false as const, reason: "no channel address this session can reach" };
        const token = await channel.prepareRotation(m.id);
        const r = await direct!.installChannel(source, name, folder, url, token, config);
        if (!r.ok) {
          await channel.discardRotation(m.id);
          return r;
        }
        await channel.promoteRotation(m.id);
        return { ok: true as const };
      },
    },
    ...(deps.direct?.binaries ? { binaries: deps.direct.binaries } : {}),
    ...(deps.direct?.commanderSocket ? { commanderSocket: deps.direct.commanderSocket } : {}),
  });
  // Account switches of native sessions: one recoverable operation each (direct/switch.ts).
  const d = direct;
  const publicChannelUrl = channelUrls.find((u) => /^https:\/\//.test(u)) ?? null;
  const urlFor = (source: string) => (d.sourceInfo(source)?.kind === "docker" ? publicChannelUrl : localChannelUrl);
  const installRotation = async (agent: AgentIdentity, path: string, config: string, promote: boolean) => {
    const m = channel.byTarget(agent.projectId, agent.source, agent.session);
    const url = urlFor(agent.source);
    if (!m) return { ok: true as const };
    if (!url) return { ok: false as const, reason: "no channel address this session can reach (AICOMMANDER_ALLOWED_ORIGINS)" };
    const token = await channel.prepareRotation(m.id);
    const r = await d.installChannel(agent.source, agent.session, path, url, token, config);
    if (!r.ok) {
      await channel.discardRotation(m.id);
      return r;
    }
    if (promote) await channel.promoteRotation(m.id);
    return { ok: true as const };
  };
  const switches = await SwitchEngine.load({
    files: store.files,
    agents: agentRegistry2,
    dispatcher,
    paused: () => writePause.paused,
    control: (pid) => controls.state(pid),
    ...(process.env.AICOMMANDER_SWITCH_VERIFY_SECONDS ? { verifyTimeoutMs: Number(process.env.AICOMMANDER_SWITCH_VERIFY_SECONDS) * 1000 } : {}),
    // Which `claude auth status` methods prove the account folder's own sign-in (read at each preflight).
    acceptedAuthMethods: () => (process.env.AICOMMANDER_SWITCH_AUTH_METHODS ?? "claude.ai,oauth").split(",").map((x) => x.trim()).filter(Boolean),
    audit: (op, detail) => void audit({ type: "direct.account_switch", outcome: op.step === "failed" ? "failed" : "succeeded", actor: { kind: "service", id: "commander:switch" }, projectId: op.projectId as ProjectIdT, detail: `${op.agent} ${op.id}: ${detail}` }).catch(() => undefined),
    runtime: {
      accounts: (pid, source) => d.accounts(pid as ProjectIdT, source, true),
      authStatus: (pid, source, name, config) => d.authStatus(pid, source, name, config),
      snapshot: (pid, source, name) => d.snapshot(pid, source, name),
      alive: (pid, source, name, proc) => d.alive(pid, source, name, proc),
      pane: (_pid, source, name) => d.paneObserve(source, name),
      park: (pid, source, name) => d.park(pid, source, name),
      transfer: (pid, source, name, id, from, to) => d.transfer(pid, source, name, id, from, to),
      launch: (pid, source, name, id, config, flags) => d.launchNative(pid, source, name, id, config, flags),
      commit: (pid, source, name, id, config) => d.commitNative(pid, source, name, id, config),
      path: (pid, source, name) => d.nativePath(pid, source, name),
      channel: {
        memberOf: (a) => channel.byTarget(a.projectId, a.source, a.session),
        prepare: (a, path, config) => installRotation(a, path, config, false),
        promote: async (id) => void (await channel.promoteRotation(id)),
        discard: (id) => channel.discardRotation(id),
        reinstall: (a, path, config) => installRotation(a, path, config, true),
        lastCall: (id) => channel.lastCall(id),
        lastStaleCall: (id) => channel.lastStaleCall(id),
        check: async (a, config) => {
          const r = await d.mcpCheck(a.projectId, a.source, a.session, config);
          const m = channel.byTarget(a.projectId, a.source, a.session);
          const who = r.tokenHash ? channel.tokenOwner(r.tokenHash) : null;
          const owner = !r.tokenHash ? "none" : !who ? "unknown" : who.memberId !== m?.id ? "other" : who.kind === "retired" ? "replaced" : "this-session";
          return { connected: r.connected, owner, line: r.line };
        },
      },
      independentWorkers: async (pid) => {
        const lane = await d.glmLane(pid as ProjectIdT).catch(() => null);
        return lane ? [{ name: "GLM coder lane", kind: "glm-lane", evidence: "runs in its own service, not in the switched Claude Code runtime" }] : [];
      },
    },
  });
  // The observer (observe/): watches the agent factory from the server, raises incidents, and runs the
  // Agent Channel auto-connect that GET /live used to start. AICOMMANDER_OBSERVE_SECONDS=0 turns it off.
  {
    const observeSeconds = Number(process.env.AICOMMANDER_OBSERVE_SECONDS ?? 30);
    const intervalMs = Number.isFinite(observeSeconds) && observeSeconds > 0 ? Math.max(5, observeSeconds) * 1000 : 0;
    const reconciler = new ChannelReconciler({ ctx, direct, channel, channelUrls, autoConnect: process.env.AICOMMANDER_DIRECT_AUTOCONNECT !== "0", loopActive: () => intervalMs > 0 });
    registerDirect(app, ctx, direct, { channel, channelUrls, reconciler, switches });
    // The secretary (secretary/): only requests written in Commander's "Ask Commander" box. It sorts each one at once
    // (answer from the live agent tree, a read-only run, a new parallel session, or a message to a named agent).
    // Terminals and their composers never go through it.
    const dd = direct;
    const secretary = await SecretaryService.load({
      files: store.files,
      claudePath: async () => deps.orchestratorDefaults?.claudePath ?? (await cliCommand("claude-code", runtimesFile)),
      accountEnv: async (id) => (id ? await accounts.envFor("claude-code", id as AccountId) : {}),
      workdir: async (pid) => {
        const r = await workspace.resolve(pid as ProjectIdT).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
        if (!r) return { reason: "Set this project's work location (a folder on this server) first." };
        if ("error" in r) return { reason: r.error };
        if (r.workspace.kind !== "local") return { reason: "This project works over SSH: parallel runs from Commander need a folder on this server." };
        return { path: r.workspace.path };
      },
      tree: (pid) => dd.activity(pid as ProjectIdT),
      agents: async (pid) => {
        await refreshAgents(pid).catch(() => undefined);
        const tree = await dd.activity(pid as ProjectIdT).catch(() => null);
        return agentRegistry2.list(pid).filter((a) => !a.name.includes("~")).map((a) => {
          const row = tree?.sources.find((s) => s.id === a.source)?.sessions.find((x) => x.tmuxSession === a.session);
          return { name: a.name, state: row ? `${row.node.state}${row.node.title ? `: ${row.node.title.slice(0, 80)}` : ""}` : "state unknown" };
        });
      },
      send: async (pid, owner, to, text, key) => {
        const r = await dispatcher.submit({ projectId: pid, from: { kind: "owner", id: owner.id, name: owner.name }, to, text, kind: "message", idempotencyKey: key });
        return { messageId: r.message.id };
      },
      messageStatus: (id) => {
        const m = dispatcher.get(id);
        return m ? { status: m.status, to: m.to.name } : null;
      },
      startSession: async (pid, o) => {
        const rec = await dd.start(pid as ProjectIdT, { accountId: o.accountId, title: o.title, model: o.model, prompt: o.prompt, secretaryRequest: o.requestId });
        void audit({ type: "secretary.session_started", outcome: "succeeded", actor: { kind: "service", id: "commander:secretary" }, projectId: pid as ProjectIdT, detail: `${rec.name} (${o.model}) for ${o.requestId}: ${o.title}`.slice(0, 300) }).catch(() => undefined);
        return { id: rec.id, name: rec.name };
      },
      paused: () => writePause.paused,
      notify: (pid) => bus.notify(pid as ProjectIdT),
      log: (m) => app.log.warn(m),
      ...(deps.secretaryRunner ? { runner: deps.secretaryRunner } : {}),
    });
    await secretary.recover((await store.listProjects()).map((x) => x.id)).catch(() => undefined);
    secretary.start();
    app.addHook("onClose", async () => secretary.stop());
    registerSecretary(app, ctx, secretary, async (id) => {
      const a = await accounts.get(id as AccountId);
      if (a.kind !== "claude-cli") throw new HttpError(409, "conflict", "that account is not a Claude Code account");
    });
    const ghMinutes = Number(process.env.AICOMMANDER_OBSERVE_GITHUB_MINUTES ?? 10);
    // The owner's watchdog thresholds per project and per agent (observe/thresholds.ts), over the environment's.
    const thresholdStore = await ThresholdStore.load(store.files, thresholdsFromEnv());
    const observer = new Observer({
      store,
      direct,
      comms: () => ctx.comms,
      reconciler,
      infra: () => ctx.infra,
      github: async (project) => {
        const r = await githubBindings.resolve(project);
        return r ? { repo: r.repo, client: r.client } : null;
      },
      definitions: async (pid) => (await listProjectAgents(ctx.brain, deps.runtimeLookup, pid)).view.agents.map((a) => ({ name: a.name, subagent: a.subagent, path: a.path, description: a.description, declaredModel: a.declaredModel })),
      inboxTools: (a) => toolAccess.check(a),
      book: await IncidentBook.load(store.files, {
        maxAttempts: Number(process.env.AICOMMANDER_OBSERVE_NOTIFY_MAX ?? 3) || 3,
        cooldownMs: (Number(process.env.AICOMMANDER_OBSERVE_NOTIFY_COOLDOWN_MINUTES ?? 30) || 30) * 60_000,
        retainMs: (Number(process.env.AICOMMANDER_OBSERVE_RETAIN_DAYS ?? 14) || 14) * 86_400_000,
      }),
      paused: () => writePause.paused,
      // No push channel exists yet: the owner sees it on the next refresh of the project's views.
      notifyOwner: (pid, incident) => {
        push.notify({ title: `Needs attention: ${incident.title}`.slice(0, 120), body: `Responsible: ${incident.responsibleActor}.`, url: pid ? `/p/${encodeURIComponent(pid)}/work${incident.rule === "blocked-prompt" ? "?needs=1" : ""}` : "/" });
        if (pid) bus.notify(pid as ProjectIdT);
        else void store.listProjects().then((ps) => ps.forEach((x) => bus.notify(x.id))).catch(() => undefined);
      },
      thresholds: thresholdStore.defaults(),
      thresholdsFor: (pid) => thresholdStore.forProject(pid),
      agentThresholds: (pid, name) => thresholdStore.forAgent(pid, name),
      intervalMs,
      githubEveryMs: Number.isFinite(ghMinutes) && ghMinutes >= 0 ? ghMinutes * 60_000 : 600_000,
    });
    registerObserve(app, ctx, observer, thresholdStore);
    // The Factory Control Tower (tower/): one collector per project over GitHub, the plan files, the agents and the GLM lane.
    const tower = new TowerService({
      files: store.files,
      github: async (project) => {
        const r = await githubBindings.resolve(project);
        return r ? { repo: r.repo, client: r.client } : null;
      },
      agents: async (project) => {
        const v = await observer.agentsView(project);
        return {
          observedAt: v.observedAt,
          freshness: v.freshness,
          agents: v.agents.map((a) => ({ ...a, pr: a.pr ? { number: a.pr.number } : null, communication: a.communication ? `${a.communication.state}: ${a.communication.reason}`.slice(0, 200) : null })),
        };
      },
      lifecycle: (agentId) => lifecycle.get(agentId),
      lane: (pid) => direct.glmLane(pid as ProjectIdT),
      incidents: (pid) => {
        const v = observer.incidentsView(pid);
        return { open: v.open, evaluatedAt: v.evaluatedAt };
      },
      changed: (pid) => ownerEvents.emit({ type: "tower.changed", projectId: pid }),
    });
    registerTower(app, ctx, tower);
    app.addHook("onClose", async () => tower.stop());
    if (process.env.AICOMMANDER_TOWER_BACKGROUND !== "0" && intervalMs > 0) {
      // Watch every active project slowly from the start, so PR and task history accrues before anyone looks.
      void store.listProjects().then((ps) => ps.filter((p) => p.status !== "archived").forEach((p) => tower.watch(p))).catch(() => undefined);
    }
    registerPush(app, ctx, push);
    ctx.incidents = async (pid) => observer.incidentsView(pid);
    if (intervalMs > 0) {
      observer.start();
      app.addHook("onClose", async () => observer.stop());
    }
  }
  registerSteering(app, ctx);
  registerWorkspace(app, ctx);
  const discovery = new ProjectDiscovery(workspace, ctx.brain);
  // A project set up from its work folder has no import source of its own: Re-import reads that folder.
  ctx.brainFromWorkspace = async (project, actor) => {
    const w = await workspace.get(project.id);
    if (!w || w.location.kind === "none") return undefined;
    return (await discovery.sync(project, actor, true)) ? ctx.brain.getIndex(project.id) : null;
  };
  registerServers(app, ctx, {
    ssh: sshServers,
    browser: new FolderBrowser(workspace, sshServers, config.remoteBrowseRoots ?? ["~", "/srv", "/var/www", "/opt"]),
    code: new ProjectCode(workspace, async (pid) => {
      const project = await store.getProject(pid);
      return project ? repoOfProject(project) : null;
    }),
    containers: projectContainers,
    discovery,
  });

  // Agent and steering files the owner edits in the project's folder (.claude/agents, CLAUDE.md, ...)
  // reach Commander by themselves: a light check every minute, a new snapshot only when one changed.
  const syncSeconds = Number(process.env.AICOMMANDER_STEERING_SYNC_SECONDS ?? 60);
  if (syncSeconds > 0) {
    let busy = false;
    const sync = async () => {
      if (busy) return;
      busy = true;
      try {
        for (const project of await store.listProjects()) {
          if (project.status === "archived") continue;
          const r = await discovery.sync(project, { kind: "service", id: "steering-sync", displayName: "Commander (automatic)" }).catch(() => null);
          if (!r) continue;
          const what = [r.added.length ? `added ${r.added.join(", ")}` : "", r.changed.length ? `changed ${r.changed.join(", ")}` : "", r.removed.length ? `removed ${r.removed.join(", ")}` : ""].filter(Boolean).join("; ");
          await audit({ type: "brain.imported", outcome: "succeeded", actor: { kind: "service", id: "steering-sync" }, projectId: project.id, detail: `automatic, from the work folder: ${what}`.slice(0, 500) });
          bus.notify(project.id);
        }
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => void sync().catch(() => undefined), Math.max(15, syncSeconds) * 1000);
    timer.unref();
    app.addHook("onClose", async () => clearInterval(timer));
  }
  return { app, ctx };
}

const RELAY_WRITES = new Set(["appendMessage", "setDeliveryState", "bindRuntime"]);

/** The relay writes to the store directly; this view pushes each of its writes to live event streams. */
function notifyingStore(store: CommanderStore, bus: ChangeBus): CommanderStore {
  return new Proxy(store, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || !RELAY_WRITES.has(prop) || typeof v !== "function") return typeof v === "function" ? v.bind(target) : v;
      return async (...args: unknown[]) => {
        const r = await (v as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        bus.notify(args[0] as Parameters<ChangeBus["notify"]>[0]);
        return r;
      };
    },
  });
}
