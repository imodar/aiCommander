import { isAbsolute } from "node:path";
import { z } from "zod";
import type { GitHubConfig } from "./github/client";

/**
 * Server configuration, from environment variables only. Secrets are never
 * passed as plain values: the owner password is a scrypt hash, and service
 * tokens are stored as SHA-256 digests in a separate 0600 file.
 */
export interface ServerConfig {
  host: string;
  port: number;
  dataRoot: string;
  owner: { username: string; passwordHash: string; displayName: string };
  /** Exact origins (scheme://host[:port]) allowed to make state-changing requests. */
  allowedOrigins: string[];
  /** false only for local http development: drops Secure and the __Host- prefix. */
  secureCookies: boolean;
  /** Passed to Fastify `trustProxy`: false, or a hop count / address list when behind a reverse proxy. */
  trustProxy: boolean | number | string;
  sessionIdleMs: number;
  sessionAbsoluteMs: number;
  servicePrincipalsFile: string | null;
  /** Absolute directories under which workspace sourceRefs may be imported. Empty = import disabled. */
  importRoots: string[];
  /** Built frontend to serve at "/" (apps/web/dist). null = API only. */
  webDist: string | null;
  /** Monitoring bridge config file (packages/monitoring). null = infra routes report "disabled". */
  infraConfigFile: string | null;
  /** MCP endpoint for external ChatGPT: enabled only when both are set. */
  mcp: { signingKeyFile: string; publicBaseUrl: URL } | null;
  /** Read-only GitHub adapter: a token file or a GitHub App. null = GitHub views report "disabled". */
  github: GitHubConfig | null;
  /** Optional JSON file naming runtime commands and API key files (never keys themselves). */
  runtimesFile: string | null;
  /** Encrypted secret store for accounts and MCP servers (outside the data root). null = those pages are read-only. */
  secretsDir: string | null;
  /** Folders a project's local work location may be under (plus the import roots). */
  workspaceRoots?: string[];
  /** Folders the owner may browse on a project's server over SSH ("~" = that login's home). */
  remoteBrowseRoots?: string[];
  /** Work mode: the orchestrator may edit files and run allowed commands in a project's work location. Off by default. */
  orchestratorWrites?: boolean;
  /** Approved GitHub writes (merge, comment, open PR) are allowed. Off by default. */
  githubWrites: boolean;
  /** GitHub API base, also used for tokens added on the Accounts page. */
  githubApiUrl: string;
  /** Backups (defaults: <dataRoot>-backups, keep 14, every 24 hours; 0 hours = no schedule). */
  backup?: { root: string; keep: number; intervalHours: number };
  /** Endpoint health poll interval; 0 = only on demand. Default 60. */
  endpointProbeSeconds?: number;
  /** Member task sessions running at once on this server, all projects together. Default 8. */
  maxParallelTasks?: number;
  /** Test-only: allow a data root on tmpfs/overlay. */
  allowUntrustedFilesystem: boolean;
}

const Env = z.object({
  AICOMMANDER_HOST: z.string().default("127.0.0.1"),
  AICOMMANDER_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  AICOMMANDER_DATA_ROOT: z.string().refine(isAbsolute, "must be an absolute path"),
  AICOMMANDER_OWNER_USERNAME: z.string().min(1).max(120),
  AICOMMANDER_OWNER_PASSWORD_HASH: z.string().startsWith("scrypt$"),
  AICOMMANDER_OWNER_DISPLAY_NAME: z.string().min(1).max(120).default("Owner"),
  AICOMMANDER_ALLOWED_ORIGINS: z.string().min(1),
  AICOMMANDER_INSECURE_DEV_COOKIES: z.enum(["0", "1"]).default("0"),
  AICOMMANDER_TRUST_PROXY: z.string().default("false"),
  AICOMMANDER_SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(7 * 24 * 60).default(8 * 60),
  AICOMMANDER_SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).max(30 * 24).default(24),
  AICOMMANDER_SERVICE_PRINCIPALS_FILE: z.string().refine(isAbsolute, "must be an absolute path").optional(),
  AICOMMANDER_IMPORT_ROOTS: z.string().default(""),
  AICOMMANDER_WEB_DIST: z.string().refine(isAbsolute, "must be an absolute path").optional(),
  AICOMMANDER_INFRA_CONFIG: z.string().refine(isAbsolute, "must be an absolute path").optional(),
  AICOMMANDER_MCP_SIGNING_KEY_FILE: z.string().refine(isAbsolute, "must be an absolute path").optional(),
  AICOMMANDER_PUBLIC_BASE_URL: z.url().optional(),
  // Owner decision (2026-11-26): localhost only for now. Binding elsewhere needs this explicit flag,
  // meant for a container whose port is published on 127.0.0.1 only.
  AICOMMANDER_GITHUB_TOKEN_FILE: z.string().refine(isAbsolute, "must be an absolute path").optional(),
  AICOMMANDER_GITHUB_APP_ID: z.string().regex(/^[0-9]{1,12}$/).optional(),
  AICOMMANDER_GITHUB_APP_KEY_FILE: z.string().refine(isAbsolute, "must be an absolute path").optional(),
  AICOMMANDER_GITHUB_APP_INSTALLATION_ID: z.coerce.number().int().positive().optional(),
  AICOMMANDER_GITHUB_API_URL: z.url().default("https://api.github.com"),
  AICOMMANDER_RUNTIMES_FILE: z.string().refine(isAbsolute, "must be an absolute path").optional(),
  AICOMMANDER_GITHUB_WRITES: z.enum(["0", "1"]).default("0"),
  AICOMMANDER_WORKSPACE_ROOTS: z.string().default(""),
  AICOMMANDER_REMOTE_BROWSE_ROOTS: z.string().default("~:/srv:/var/www:/opt"),
  AICOMMANDER_ORCHESTRATOR_WRITES: z.enum(["0", "1"]).default("0"),
  AICOMMANDER_SECRETS_DIR: z.string().refine(isAbsolute, "must be an absolute path").optional(),
  AICOMMANDER_ALLOW_NON_LOOPBACK_BIND: z.enum(["0", "1"]).default("0"),
  AICOMMANDER_BACKUP_ROOT: z.string().refine(isAbsolute, "must be an absolute path").optional(),
  AICOMMANDER_BACKUP_KEEP: z.coerce.number().int().min(1).max(500).default(14),
  AICOMMANDER_BACKUP_INTERVAL_HOURS: z.coerce.number().min(0).max(24 * 30).default(24),
  AICOMMANDER_ENDPOINT_PROBE_SECONDS: z.coerce.number().int().min(0).max(86_400).default(60),
  AICOMMANDER_MAX_PARALLEL_TASKS: z.coerce.number().int().min(1).max(64).default(8),
});

function parseTrustProxy(v: string): boolean | number | string {
  if (v === "false" || v === "") return false;
  if (v === "true") throw new Error("AICOMMANDER_TRUST_PROXY=true trusts every hop; give a hop count or proxy address instead");
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

function parseOrigin(o: string): string {
  const u = new URL(o);
  if (u.origin !== o) throw new Error(`AICOMMANDER_ALLOWED_ORIGINS entry must be a bare origin: ${o}`);
  return u.origin;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`invalid configuration: ${fields}`);
  }
  const e = parsed.data;
  const importRoots = e.AICOMMANDER_IMPORT_ROOTS.split(":").filter(Boolean);
  for (const r of importRoots) if (!isAbsolute(r)) throw new Error(`import root must be absolute: ${r}`);
  const workspaceRoots = e.AICOMMANDER_WORKSPACE_ROOTS.split(":").filter(Boolean);
  for (const r of workspaceRoots) if (!isAbsolute(r)) throw new Error(`workspace root must be absolute: ${r}`);
  const remoteBrowseRoots = e.AICOMMANDER_REMOTE_BROWSE_ROOTS.split(":").filter(Boolean);
  for (const r of remoteBrowseRoots) {
    if (!(r === "~" || r.startsWith("~/") || isAbsolute(r)) || /[\x00-\x1f\x7f]/.test(r) || r.split("/").includes("..")) throw new Error(`remote browse root must be absolute or start with ~: ${r}`);
  }
  const loopbackHost = /^(127\.0\.0\.1|::1|localhost)$/.test(e.AICOMMANDER_HOST);
  if (!loopbackHost && e.AICOMMANDER_ALLOW_NON_LOOPBACK_BIND !== "1") {
    throw new Error("Commander is localhost-only for now: AICOMMANDER_HOST must be a loopback address (set AICOMMANDER_ALLOW_NON_LOOPBACK_BIND=1 only inside a container published on 127.0.0.1)");
  }
  if (Boolean(e.AICOMMANDER_MCP_SIGNING_KEY_FILE) !== Boolean(e.AICOMMANDER_PUBLIC_BASE_URL)) {
    throw new Error("set both AICOMMANDER_MCP_SIGNING_KEY_FILE and AICOMMANDER_PUBLIC_BASE_URL to enable MCP, or neither");
  }
  const appVars = [e.AICOMMANDER_GITHUB_APP_ID, e.AICOMMANDER_GITHUB_APP_KEY_FILE, e.AICOMMANDER_GITHUB_APP_INSTALLATION_ID].filter((v) => v !== undefined).length;
  if (appVars !== 0 && appVars !== 3) throw new Error("set all of AICOMMANDER_GITHUB_APP_ID, _APP_KEY_FILE and _APP_INSTALLATION_ID, or none");
  if (appVars === 3 && e.AICOMMANDER_GITHUB_TOKEN_FILE) throw new Error("configure GitHub with a token file or a GitHub App, not both");
  const github: GitHubConfig | null = e.AICOMMANDER_GITHUB_TOKEN_FILE
    ? { mode: "token", tokenFile: e.AICOMMANDER_GITHUB_TOKEN_FILE, apiUrl: e.AICOMMANDER_GITHUB_API_URL }
    : appVars === 3
      ? { mode: "app", appId: e.AICOMMANDER_GITHUB_APP_ID!, privateKeyFile: e.AICOMMANDER_GITHUB_APP_KEY_FILE!, installationId: e.AICOMMANDER_GITHUB_APP_INSTALLATION_ID!, apiUrl: e.AICOMMANDER_GITHUB_API_URL }
      : null;
  const secureCookies = e.AICOMMANDER_INSECURE_DEV_COOKIES !== "1";
  const allowedOrigins = e.AICOMMANDER_ALLOWED_ORIGINS.split(",").map((s) => parseOrigin(s.trim()));
  if (!secureCookies && !loopbackHost && e.AICOMMANDER_ALLOW_NON_LOOPBACK_BIND !== "1") {
    throw new Error("AICOMMANDER_INSECURE_DEV_COOKIES=1 is only allowed when listening on loopback");
  }
  if (secureCookies && allowedOrigins.some((o) => o.startsWith("http:") && !/^http:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(o))) {
    throw new Error("plain-http origins are only allowed for localhost");
  }
  return {
    host: e.AICOMMANDER_HOST,
    port: e.AICOMMANDER_PORT,
    dataRoot: e.AICOMMANDER_DATA_ROOT,
    owner: {
      username: e.AICOMMANDER_OWNER_USERNAME,
      passwordHash: e.AICOMMANDER_OWNER_PASSWORD_HASH,
      displayName: e.AICOMMANDER_OWNER_DISPLAY_NAME,
    },
    allowedOrigins,
    secureCookies,
    trustProxy: parseTrustProxy(e.AICOMMANDER_TRUST_PROXY),
    sessionIdleMs: e.AICOMMANDER_SESSION_IDLE_MINUTES * 60_000,
    sessionAbsoluteMs: e.AICOMMANDER_SESSION_ABSOLUTE_HOURS * 3_600_000,
    servicePrincipalsFile: e.AICOMMANDER_SERVICE_PRINCIPALS_FILE ?? null,
    importRoots,
    webDist: e.AICOMMANDER_WEB_DIST ?? null,
    infraConfigFile: e.AICOMMANDER_INFRA_CONFIG ?? null,
    mcp: e.AICOMMANDER_MCP_SIGNING_KEY_FILE && e.AICOMMANDER_PUBLIC_BASE_URL ? { signingKeyFile: e.AICOMMANDER_MCP_SIGNING_KEY_FILE, publicBaseUrl: new URL(e.AICOMMANDER_PUBLIC_BASE_URL) } : null,
    github,
    runtimesFile: e.AICOMMANDER_RUNTIMES_FILE ?? null,
    secretsDir: e.AICOMMANDER_SECRETS_DIR ?? null,
    githubApiUrl: e.AICOMMANDER_GITHUB_API_URL,
    backup: {
      root: e.AICOMMANDER_BACKUP_ROOT ?? `${e.AICOMMANDER_DATA_ROOT.replace(/\/+$/, "")}-backups`,
      keep: e.AICOMMANDER_BACKUP_KEEP,
      intervalHours: e.AICOMMANDER_BACKUP_INTERVAL_HOURS,
    },
    endpointProbeSeconds: e.AICOMMANDER_ENDPOINT_PROBE_SECONDS,
    maxParallelTasks: e.AICOMMANDER_MAX_PARALLEL_TASKS,
    githubWrites: e.AICOMMANDER_GITHUB_WRITES === "1",
    workspaceRoots,
    remoteBrowseRoots,
    orchestratorWrites: e.AICOMMANDER_ORCHESTRATOR_WRITES === "1",
    allowUntrustedFilesystem: false,
  };
}
