import { readFile, stat } from "node:fs/promises";
import { createMcpEndpoint } from "@aicommander/mcp";
import type { CommanderStore } from "@aicommander/filestore";
import type { FastifyBaseLogger } from "fastify";
import type { AppContext } from "../app";

/*
 * Mounts the MCP endpoint for external ChatGPT (packages/mcp) at the server
 * root. It owns its OAuth and /mcp paths and does its own authentication and
 * body parsing, so those requests bypass Fastify entirely (ctx.mountRaw).
 * Write tools stay off: ChatGPT Pro supports read/fetch connectors only and
 * the owner asked to keep MCP read-only.
 */

const MCP_PATHS = new Set(["/authorize", "/token", "/register", "/revoke", "/oauth/consent", "/mcp"]);

export function isMcpPath(p: string): boolean {
  return MCP_PATHS.has(p) || p.startsWith("/.well-known/oauth-");
}

/** The key must be a 0600 regular file owned by the server user, holding at least 32 bytes. */
export async function readSigningKey(file: string): Promise<Buffer> {
  const st = await stat(file);
  if (!st.isFile()) throw new Error("MCP signing key is not a regular file");
  if ((st.mode & 0o077) !== 0) throw new Error("MCP signing key file must be chmod 600");
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error("MCP signing key file must be owned by the server user");
  const key = await readFile(file);
  if (key.length < 32) throw new Error("MCP signing key must be at least 32 bytes");
  return key;
}

export async function mountMcp(
  ctx: AppContext,
  store: CommanderStore,
  opts: { publicBaseUrl: URL; signingKey: Buffer; trustProxyHops: number; log: FastifyBaseLogger },
): Promise<void> {
  const loopback = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(opts.publicBaseUrl.hostname);
  const mcp = await createMcpEndpoint(store, {
    publicBaseUrl: opts.publicBaseUrl,
    signingKey: opts.signingKey,
    ownerAuth: async (req) => ctx.ownerFromCookieHeader(req.headers.cookie),
    loginUrl: (returnTo) => `/login?return=${encodeURIComponent(returnTo)}`,
    // Structured log line per decision; the record never contains tokens or message text.
    audit: (e) => opts.log.info({ audit: e }, "mcp audit"),
    enableWriteTools: false,
    allowInsecureLoopback: loopback && opts.publicBaseUrl.protocol === "http:",
    trustProxyHops: opts.trustProxyHops,
  });
  ctx.mountRaw(isMcpPath, mcp.app);
}
