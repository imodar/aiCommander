import { SecretVault } from "../src/accounts/vault";
import type { RuntimesFile } from "../src/runtimes/registry";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import type { FastifyInstance } from "fastify";
import { type AppDeps, buildApp, type AppContext } from "../src/app";
import { hashPassword } from "../src/auth/password";
import { newServiceToken, ServicePrincipals } from "../src/auth/principals";
import type { ServerConfig } from "../src/config";

export const ORIGIN = "http://127.0.0.1:5173";
export const USER = "modar";
export const PASSWORD = "correct horse battery staple";

let cachedHash: string | null = null;

export interface TestServer {
  app: FastifyInstance;
  ctx: AppContext;
  store: CommanderStore;
  root: string;
  clock: { t: number };
  tokens: Record<string, string>;
  close(): Promise<void>;
}

export async function startServer(opts: {
  config?: Partial<ServerConfig>;
  principals?: (tokens: Record<string, string>) => unknown[];
  sseHeartbeatMs?: number;
  advisorRuntimes?: AppDeps["advisorRuntimes"];
  runtimeLookup?: AppDeps["runtimeLookup"];
  runtimesFile?: RuntimesFile;
  fetch?: typeof fetch;
  orchestratorDefaults?: AppDeps["orchestratorDefaults"];
  workspaceExec?: AppDeps["workspaceExec"];
  memberRunner?: AppDeps["memberRunner"];
  direct?: AppDeps["direct"];
  secretaryRunner?: AppDeps["secretaryRunner"];
  /** Opens a secret store (vault) in <root>/secrets for accounts and MCP servers. */
  secrets?: boolean;
  /** Registers extra routes/mounts before the app boots. */
  setup?: (t: { app: FastifyInstance; ctx: AppContext; store: CommanderStore }) => Promise<void> | void;
} = {}): Promise<TestServer> {
  cachedHash ??= await hashPassword(PASSWORD);
  const root = await mkdtemp(path.join(os.tmpdir(), "aic-server-"));
  await mkdir(path.join(root, "data"), { mode: 0o700 });
  const store = await CommanderStore.open(path.join(root, "data"), { filesystemPolicy: "allow-untrusted-for-tests" });
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    dataRoot: path.join(root, "data"),
    owner: { username: USER, passwordHash: cachedHash, displayName: "Modar" },
    allowedOrigins: [ORIGIN],
    secureCookies: false,
    trustProxy: false,
    sessionIdleMs: 60 * 60_000,
    sessionAbsoluteMs: 24 * 3_600_000,
    servicePrincipalsFile: null,
    importRoots: [],
    webDist: null,
    infraConfigFile: null,
    mcp: null,
    github: null,
    runtimesFile: null,
    secretsDir: null,
    githubApiUrl: "https://api.github.com",
    githubWrites: false,
    allowUntrustedFilesystem: true,
    ...opts.config,
  };
  const tokens: Record<string, string> = {};
  const principals = opts.principals ? ServicePrincipals.fromJson(opts.principals(tokens)) : ServicePrincipals.empty();
  const clock = { t: Date.now() };
  let vault: SecretVault | null = null;
  if (opts.secrets) {
    await mkdir(path.join(root, "secrets"), { mode: 0o700 });
    vault = await SecretVault.open(path.join(root, "secrets"), path.join(root, "data"));
  }
  const { app, ctx } = await buildApp({ config, store, principals, vault, now: () => clock.t, sseHeartbeatMs: opts.sseHeartbeatMs ?? 15_000, advisorRuntimes: opts.advisorRuntimes, runtimeLookup: opts.runtimeLookup, ...(opts.runtimesFile ? { runtimesFile: opts.runtimesFile } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.orchestratorDefaults ? { orchestratorDefaults: opts.orchestratorDefaults } : {}), ...(opts.workspaceExec ? { workspaceExec: opts.workspaceExec } : {}), ...(opts.memberRunner ? { memberRunner: opts.memberRunner } : {}), ...(opts.direct ? { direct: opts.direct } : {}), ...(opts.secretaryRunner ? { secretaryRunner: opts.secretaryRunner } : {}), sshDir: path.join(root, "ssh") });
  await opts.setup?.({ app, ctx, store });
  await app.ready();
  return {
    app,
    ctx,
    store,
    root,
    clock,
    tokens,
    async close() {
      await app.close();
      await store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** Creates a principals-file entry and remembers the plaintext token under `name`. */
export function servicePrincipal(tokens: Record<string, string>, name: string, entry: { projects: "*" | string[]; scopes: string[]; kind?: string }) {
  const { token, sha256 } = newServiceToken();
  tokens[name] = token;
  return { actor: { kind: entry.kind ?? "service", id: name }, tokenSha256: sha256, projects: entry.projects, scopes: entry.scopes };
}

export interface Browser {
  cookie: string;
  csrf: string;
  headers(extra?: Record<string, string>): Record<string, string>;
}

export async function login(app: FastifyInstance): Promise<Browser> {
  const res = await app.inject({ method: "POST", url: "/api/auth/login", headers: { "content-type": "application/json", origin: ORIGIN }, payload: { username: USER, password: PASSWORD } });
  if (res.statusCode !== 204) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
  const cookie = String(res.headers["set-cookie"]).split(";")[0]!;
  const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
  const csrf = me.json().csrfToken as string;
  return {
    cookie,
    csrf,
    headers: (extra = {}) => ({ cookie, "x-csrf-token": csrf, origin: ORIGIN, "content-type": "application/json", ...extra }),
  };
}

export async function createProject(app: FastifyInstance, b: Browser, slug: string, sourceRefs: unknown[] = []) {
  const res = await app.inject({ method: "POST", url: "/api/projects", headers: b.headers(), payload: { name: slug, slug, sourceRefs } });
  if (res.statusCode !== 201) throw new Error(`create project failed: ${res.statusCode} ${res.body}`);
  return res.json() as { id: string };
}

export async function openSession(app: FastifyInstance, b: Browser, pid: string, title = "Main") {
  const res = await app.inject({ method: "POST", url: `/api/projects/${pid}/sessions`, headers: b.headers(), payload: { title } });
  if (res.statusCode !== 201) throw new Error(`open session failed: ${res.statusCode} ${res.body}`);
  return res.json() as { id: string };
}
