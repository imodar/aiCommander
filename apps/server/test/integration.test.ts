import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerStatic } from "../src/http/static";
import { registerInfra } from "../src/integrations/infra";
import { isMcpPath, mountMcp } from "../src/integrations/mcp";
import { createProject, login, openSession, servicePrincipal, startServer, type TestServer } from "./helpers";

let s: TestServer | null = null;
const dirs: string[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function fakeDist() {
  const base = await mkdtemp(path.join(os.tmpdir(), "aic-web-"));
  dirs.push(base);
  const dist = path.join(base, "dist");
  await mkdir(path.join(dist, "assets"), { recursive: true });
  await writeFile(path.join(dist, "index.html"), "<!doctype html><script src=/boot.js></script>");
  await writeFile(path.join(dist, "boot.js"), "console.log(1)");
  await writeFile(path.join(dist, "assets", "index-abc.js"), "export{}");
  await writeFile(path.join(base, "secret.txt"), "outside");
  await symlink(path.join(base, "secret.txt"), path.join(dist, "leak.txt"));
  return dist;
}

describe("static frontend", () => {
  it("serves the build with a strict CSP and SPA fallback, never /api or files outside dist", async () => {
    const dist = await fakeDist();
    s = await startServer({ setup: ({ app }) => registerStatic(app, dist) });
    const shell = await s.app.inject("/projects/abc");
    expect(shell.statusCode).toBe(200);
    expect(shell.headers["content-type"]).toMatch(/text\/html/);
    const csp = String(shell.headers["content-security-policy"]);
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(shell.headers["cache-control"]).toBe("no-cache");

    const asset = await s.app.inject("/assets/index-abc.js");
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["content-type"]).toMatch(/javascript/);
    expect(asset.headers["cache-control"]).toMatch(/immutable/);

    expect((await s.app.inject("/leak.txt")).statusCode).toBe(404);
    expect((await s.app.inject("/../secret.txt")).statusCode).toBe(404);
    expect((await s.app.inject("/%2e%2e/secret.txt")).statusCode).toBe(404);
    expect((await s.app.inject("/assets/missing.js")).statusCode).toBe(404);

    // Unknown API paths stay protected API responses, not the shell.
    const unauth = await s.app.inject("/api/nope");
    expect(unauth.statusCode).toBe(404);
    expect(unauth.headers["content-type"]).toMatch(/json/);
    const b = await login(s.app);
    const api2 = await s.app.inject({ url: "/api/nope", headers: { cookie: b.cookie } });
    expect(api2.statusCode).toBe(404);
    expect(api2.json().error.code).toBe("not_found");
    expect(String(api2.headers["content-security-policy"])).toContain("default-src 'none'");
  });
});

describe("raw mounts (MCP)", () => {
  it("routes exactly the MCP paths to the mounted app, with owner lookup from the cookie", async () => {
    expect(isMcpPath("/mcp")).toBe(true);
    expect(isMcpPath("/.well-known/oauth-authorization-server")).toBe(true);
    expect(isMcpPath("/%6dcp")).toBe(false);
    expect(isMcpPath("/api/projects")).toBe(false);

    s = await startServer({
      setup: ({ app, ctx, store }) => mountMcp(ctx, store, { publicBaseUrl: new URL("http://127.0.0.1:8787"), signingKey: randomBytes(32), trustProxyHops: 0, log: app.log }),
    });
    // Raw mounts write to the real socket, so exercise them over HTTP rather than inject().
    await s.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (s.app.server.address() as AddressInfo).port;
    const call = (method: string, p: string, body?: string) =>
      new Promise<{ status: number; body: string }>((ok, fail) => {
        const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: { host: "127.0.0.1:8787", "content-type": "application/json" } }, (res) => {
          let b = "";
          res.on("data", (d) => (b += d));
          res.on("end", () => ok({ status: res.statusCode ?? 0, body: b }));
        });
        req.on("error", fail);
        req.end(body);
      });
    const meta = await call("GET", "/.well-known/oauth-authorization-server");
    expect(meta.status).toBe(200);
    expect(JSON.parse(meta.body).issuer).toMatch(/^http:\/\/127\.0\.0\.1:8787/);
    const mcp = await call("POST", "/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    expect(mcp.status).toBe(401);
    // Encoded variants are not the MCP app's, and Fastify's auth still applies.
    expect((await call("POST", "/%6dcp", "{}")).status).toBe(401);

    expect(s.ctx.ownerFromCookieHeader(undefined)).toBeNull();
    expect(s.ctx.ownerFromCookieHeader("aic_session=bogus")).toBeNull();
    const b = await login(s.app);
    expect(s.ctx.ownerFromCookieHeader(b.cookie)).toEqual({ id: "owner", displayName: "Modar" });
  });
});

describe("infrastructure routes", () => {
  it("are owner-only and report disabled when monitoring is not configured", async () => {
    s = await startServer({
      principals: (t) => [servicePrincipal(t, "reader", { projects: "*", scopes: ["read"] })],
      setup: ({ app, ctx }) => registerInfra(app, ctx, null),
    });
    expect((await s.app.inject("/api/infra/servers")).statusCode).toBe(401);
    expect((await s.app.inject({ url: "/api/infra/servers", headers: { authorization: `Bearer ${s.tokens.reader}` } })).statusCode).toBe(403);
    const b = await login(s.app);
    const r = await s.app.inject({ url: "/api/infra/servers", headers: { cookie: b.cookie } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ data: null, capability: "disabled" });
    expect((await s.app.inject({ method: "POST", url: "/api/infra/servers", headers: b.headers(), payload: {} })).statusCode).toBe(405);
  });
});

describe("infrastructure event stream", () => {
  it("sends ready on connect and ends when the server closes", async () => {
    s = await startServer({ setup: ({ app, ctx }) => registerInfra(app, ctx, null) });
    await s.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (s.app.server.address() as AddressInfo).port;
    const b = await login(s.app);
    let body = "";
    let ended = false;
    await new Promise<void>((ok, fail) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/api/infra/events", headers: { cookie: b.cookie } }, (res) => {
        res.setEncoding("utf8");
        res.on("data", (d: string) => {
          body += d;
          if (body.includes("event: ready")) ok();
        });
        res.on("end", () => (ended = true));
      });
      req.on("error", fail);
    });
    const t0 = Date.now();
    await s.close();
    s = null;
    expect(Date.now() - t0).toBeLessThan(2000);
    await new Promise((r) => setTimeout(r, 50));
    expect(ended).toBe(true);
  });
});

describe("session status", () => {
  it("is owner-only, and paused keeps conversation while archived refuses it", async () => {
    s = await startServer({ principals: (t) => [servicePrincipal(t, "bridge", { projects: "*", scopes: ["read", "write"], kind: "agent" })] });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const sess = await openSession(s.app, b, p.id);
    const statusUrl = `/api/projects/${p.id}/sessions/${sess.id}/status`;
    const msgUrl = `/api/projects/${p.id}/sessions/${sess.id}/messages`;
    const msg = (text: string) => ({ kind: "chat", content: { type: "text", text } });

    const bearer = { authorization: `Bearer ${s.tokens.bridge}`, "content-type": "application/json" };
    expect((await s.app.inject({ method: "POST", url: statusUrl, headers: bearer, payload: { to: "paused" } })).statusCode).toBe(403);

    const paused = await s.app.inject({ method: "POST", url: statusUrl, headers: b.headers(), payload: { to: "paused", reason: "demo" } });
    expect(paused.statusCode).toBe(200);
    expect(paused.json().status).toBe("paused");
    expect((await s.app.inject({ method: "POST", url: msgUrl, headers: b.headers(), payload: msg("still talking") })).statusCode).toBe(201);

    expect((await s.app.inject({ method: "POST", url: statusUrl, headers: b.headers(), payload: { to: "archived" } })).json().status).toBe("archived");
    const refused = await s.app.inject({ method: "POST", url: msgUrl, headers: b.headers(), payload: msg("too late") });
    expect(refused.statusCode).toBe(409);
    expect((await s.app.inject({ method: "POST", url: statusUrl, headers: b.headers(), payload: { to: "frozen" } })).statusCode).toBe(400);
  });
});
