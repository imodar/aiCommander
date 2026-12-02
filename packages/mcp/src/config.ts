import type { Request } from "express";
import type { CommanderServices } from "./services";

export const SCOPE_READ = "commander:read";
export const SCOPE_WRITE = "commander:write";
export const SUPPORTED_SCOPES = [SCOPE_READ, SCOPE_WRITE] as const;

/** The authenticated human owner, as resolved by the backend's own login/session layer. */
export interface OwnerIdentity {
  id: string;
  displayName?: string;
}

/** One audit record per authorization decision or tool call. Never contains tokens or message text. */
export interface McpAuditEvent {
  at: string;
  type:
    | "oauth.client_registered"
    | "oauth.consent_granted"
    | "oauth.consent_denied"
    | "oauth.token_issued"
    | "oauth.token_refreshed"
    | "oauth.refresh_reuse_detected"
    | "oauth.token_revoked"
    | "mcp.tool_call";
  clientId?: string;
  ownerId?: string;
  tool?: string;
  scopes?: string[];
  outcome: "allow" | "deny" | "error";
  detail?: string;
}

export interface McpConfig {
  /**
   * Public HTTPS origin the server is reachable at, e.g. https://commander.example.com.
   * The MCP endpoint is `${publicBaseUrl}/mcp`; tokens are bound to that resource.
   */
  publicBaseUrl: URL;
  /**
   * At least 32 random bytes, provisioned outside the data volume (secret store / env). Used to derive
   * client secrets, so no client secret is ever written to disk. Rotating it invalidates registered clients.
   */
  signingKey: Buffer;
  /**
   * Resolves the owner from the request (the backend's session cookie). Return null when not logged in.
   * The consent page is only shown to a logged-in owner; nothing else can approve a client.
   */
  ownerAuth: (req: Request) => Promise<OwnerIdentity | null>;
  /** Where to send a browser that is not logged in. Receives the same-origin path (with query) to come back to, e.g. "/authorize?...". */
  loginUrl: (returnTo: string) => string;
  /**
   * Redirect URIs a dynamically registered client may use. A URI is accepted if it matches one of these
   * exactly or, for entries ending in `/*`, is the prefix plus one safe path segment.
   * Default: ChatGPT's connector callbacks only.
   */
  allowedRedirectUris?: string[];
  /** Write tools are off unless explicitly enabled by the owner. Default false. */
  enableWriteTools?: boolean;
  /** Allow an http://localhost base URL and redirects (tests and local dev only). Default false. */
  allowInsecureLoopback?: boolean;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
  maxClients?: number;
  /** Express "trust proxy" setting: number of reverse-proxy hops in front of this server. Default 0 (none). Used for per-IP rate limits. */
  trustProxyHops?: number;
  /** Requests per minute per IP on /mcp. */
  mcpRateLimitPerMinute?: number;
  audit?: (e: McpAuditEvent) => void;
  /**
   * Commander's shared services (agents, messages, bottlenecks, approvals). Without them only the
   * file-store read tools exist. Write tools additionally need enableWriteTools and the write scope.
   */
  services?: CommanderServices;
}

export const DEFAULT_ALLOWED_REDIRECT_URIS = [
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://chatgpt.com/connector/oauth/*",
];

export interface ResolvedConfig extends Required<Omit<McpConfig, "audit" | "services">> {
  audit: (e: McpAuditEvent) => void;
  services?: CommanderServices;
  mcpUrl: URL;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function resolveConfig(c: McpConfig): ResolvedConfig {
  const base = new URL(c.publicBaseUrl.href);
  if (base.search || base.hash || base.pathname !== "/") {
    throw new Error("publicBaseUrl must be an origin without path, query or fragment");
  }
  const loopbackOk = (u: URL) => c.allowInsecureLoopback === true && u.protocol === "http:" && LOOPBACK.has(u.hostname);
  if (base.protocol !== "https:" && !loopbackOk(base)) throw new Error("publicBaseUrl must use https");
  const allowed = c.allowedRedirectUris ?? DEFAULT_ALLOWED_REDIRECT_URIS;
  for (const u of allowed) {
    if (u.endsWith("*") && !u.endsWith("/*")) throw new Error(`wildcard redirect must end in "/*": ${u}`);
    const url = new URL(u.endsWith("*") ? u.slice(0, -1) + "x" : u);
    if (url.protocol !== "https:" && !loopbackOk(url)) throw new Error(`allowed redirect URI must use https: ${u}`);
  }
  if (!Buffer.isBuffer(c.signingKey) || c.signingKey.byteLength < 32) throw new Error("signingKey must be at least 32 bytes");
  return {
    publicBaseUrl: base,
    signingKey: c.signingKey,
    ownerAuth: c.ownerAuth,
    loginUrl: c.loginUrl,
    allowedRedirectUris: allowed,
    enableWriteTools: c.enableWriteTools ?? false,
    allowInsecureLoopback: c.allowInsecureLoopback ?? false,
    accessTokenTtlSec: c.accessTokenTtlSec ?? 3600,
    refreshTokenTtlSec: c.refreshTokenTtlSec ?? 30 * 24 * 3600,
    maxClients: c.maxClients ?? 50,
    mcpRateLimitPerMinute: c.mcpRateLimitPerMinute ?? 120,
    trustProxyHops: c.trustProxyHops ?? 0,
    audit: c.audit ?? ((e) => process.stderr.write(JSON.stringify({ mcpAudit: e }) + "\n")),
    mcpUrl: new URL("/mcp", base),
    ...(c.services ? { services: c.services } : {}),
  };
}

export function redirectAllowed(uri: string, allowed: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.hash) return false;
  return allowed.some((a) => {
    if (!a.endsWith("/*")) return uri === a;
    const prefix = a.slice(0, -1);
    return uri.startsWith(prefix) && /^[A-Za-z0-9_-]{1,128}$/.test(uri.slice(prefix.length));
  });
}
