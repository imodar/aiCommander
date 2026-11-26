/**
 * Stand-alone MCP endpoint for validating ChatGPT connectivity before the backend mounts it.
 *
 *   DATA_DIR=/srv/aicommander-data \
 *   PUBLIC_BASE_URL=https://commander.example.com \
 *   MCP_SIGNING_KEY_FILE=/run/secrets/mcp_signing_key   # 32+ random bytes, outside the data volume
 *   npx tsx packages/mcp/dev/serve.ts
 *
 * Listens on 127.0.0.1:${PORT:-8787} only; put it behind your HTTPS reverse proxy (it must forward the
 * original Host header). Owner login here is a stand-in for the backend's real login: the process prints
 * a one-time login link at start. Write tools stay off unless MCP_ENABLE_WRITE=1.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import express from "express";
import { CommanderStore } from "@aicommander/filestore";
import { createMcpEndpoint } from "../src/index";

const dataDir = process.env.DATA_DIR;
const publicBase = process.env.PUBLIC_BASE_URL;
const keyFile = process.env.MCP_SIGNING_KEY_FILE;
if (!dataDir || !publicBase || !keyFile) {
  console.error("DATA_DIR, PUBLIC_BASE_URL and MCP_SIGNING_KEY_FILE are required");
  process.exit(2);
}
const signingKey = readFileSync(keyFile);
const port = Number(process.env.PORT ?? 8787);
const loopback = new URL(publicBase).protocol === "http:";

// One-time login key: valid once, for 10 minutes after start. Restart the runner for a new one.
let loginKey: string | null = randomBytes(24).toString("base64url");
const loginKeyExpiresAt = Date.now() + 10 * 60_000;
// The owner session it creates expires server-side after an hour, whatever the cookie says.
const SESSION_TTL_MS = 60 * 60_000;
let session: { value: string; expiresAt: number } | null = null;
const COOKIE = "aic_dev_owner";
const sameSecret = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Tests may run on tmpfs; never set this for real data.
const store = await CommanderStore.open(dataDir, process.env.AICOMMANDER_DEV_ALLOW_UNTRUSTED_FS === "1" ? { filesystemPolicy: "allow-untrusted-for-tests" } : {});
const ep = await createMcpEndpoint(store, {
  publicBaseUrl: new URL(publicBase),
  signingKey,
  allowInsecureLoopback: loopback,
  enableWriteTools: process.env.MCP_ENABLE_WRITE === "1",
  ownerAuth: async (req) => {
    const m = /(?:^|;\s*)aic_dev_owner=([^;]+)/.exec(req.headers.cookie ?? "");
    if (!session || session.expiresAt < Date.now() || !m?.[1] || !sameSecret(m[1], session.value)) return null;
    return { id: "owner", displayName: "Owner (dev login)" };
  },
  loginUrl: (returnTo) => `/dev-login?return=${encodeURIComponent(returnTo)}`,
});

const app = express();
app.disable("x-powered-by");
// Dev only: a tunnel (cloudflared, ngrok) may connect with Host set to this local origin. We listen on
// loopback only, so treat that as the public host; any other Host is still refused by the endpoint.
const publicHost = new URL(publicBase).host;
app.use((req, _res, next) => {
  if (req.headers.host === `127.0.0.1:${port}` || req.headers.host === `localhost:${port}`) req.headers.host = publicHost;
  next();
});
app.get("/dev-login", (req, res) => {
  const ret = typeof req.query.return === "string" ? req.query.return : "/";
  const key = typeof req.query.key === "string" ? req.query.key : "";
  const safeReturn = ret.startsWith("/authorize?") ? ret : "/";
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  const m = /(?:^|;\s*)aic_dev_owner=([^;]+)/.exec(req.headers.cookie ?? "");
  if (session && session.expiresAt > Date.now() && m?.[1] && sameSecret(m[1], session.value)) {
    res.redirect(302, safeReturn); // already logged in
    return;
  }
  const valid = loginKey !== null && Date.now() < loginKeyExpiresAt && sameSecret(key, loginKey);
  if (!valid) {
    res.status(401).type("text").send("Not logged in. The one-time login link is used up or expired: restart the dev runner for a new one.");
    return;
  }
  loginKey = null; // consumed
  session = { value: randomBytes(32).toString("base64url"), expiresAt: Date.now() + SESSION_TTL_MS };
  res.cookie(COOKIE, session.value, { httpOnly: true, sameSite: "lax", secure: !loopback, path: "/", maxAge: SESSION_TTL_MS });
  res.redirect(302, safeReturn);
});
app.use(ep.app);
app.listen(port, "127.0.0.1", () => {
  console.log(`MCP endpoint: ${ep.config.mcpUrl.href}`);
  console.log(`One-time owner login, valid 10 minutes (open in the browser you use for ChatGPT): ${new URL(`/dev-login?key=${loginKey}`, publicBase).href}`);
});
