import { newId } from "@aicommander/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createProject, login, openSession, ORIGIN, PASSWORD, servicePrincipal, startServer, type TestServer, USER } from "./helpers";

let s: TestServer | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const json = { "content-type": "application/json" };

describe("authentication", () => {
  it("only /api/health is public", async () => {
    s = await startServer();
    expect((await s.app.inject("/api/health")).statusCode).toBe(200);
    for (const url of ["/api/projects", "/api/auth/me", `/api/projects/${newId("project")}/events`]) {
      const r = await s.app.inject(url);
      expect(r.statusCode, url).toBe(401);
      expect(r.json().error.code).toBe("unauthorized");
    }
  });

  it("rejects wrong credentials, then rate-limits", async () => {
    s = await startServer();
    for (let i = 0; i < 5; i++) {
      const r = await s.app.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { username: USER, password: "wrong password!" } });
      expect(r.statusCode).toBe(401);
    }
    const blocked = await s.app.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { username: USER, password: PASSWORD } });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    s.clock.t += 16 * 60_000;
    expect((await s.app.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { username: USER, password: PASSWORD } })).statusCode).toBe(204);
  });

  it("authenticates by matched route, not raw URL (percent-encoded paths)", async () => {
    s = await startServer();
    for (const url of ["/%61pi/auth/logout", "/api/%61uth/logout", "/%61pi/projects"]) {
      const r = await s.app.inject({ method: "POST", url, headers: json, payload: {} });
      expect(r.statusCode, url).toBe(401);
    }
    expect((await s.app.inject("/nope")).statusCode).toBe(401);
  });

  it("parallel wrong guesses cannot exceed the per-address limit", async () => {
    s = await startServer();
    const rs = await Promise.all(
      Array.from({ length: 20 }, () => s!.app.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { username: USER, password: "wrong password!" } })),
    );
    const codes = rs.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 401).length).toBeLessThanOrEqual(5);
    expect(codes.every((c) => c === 401 || c === 429)).toBe(true);
  });

  it("wrong username with right password fails", async () => {
    s = await startServer();
    const r = await s.app.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { username: "admin", password: PASSWORD } });
    expect(r.statusCode).toBe(401);
  });

  it("sets an HttpOnly SameSite=Strict cookie; secure mode adds Secure and __Host-", async () => {
    s = await startServer();
    let r = await s.app.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { username: USER, password: PASSWORD } });
    let c = String(r.headers["set-cookie"]);
    expect(c).toMatch(/^aic_session=/);
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/SameSite=Strict/);
    await s.close();
    s = await startServer({ config: { secureCookies: true } });
    r = await s.app.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { username: USER, password: PASSWORD } });
    c = String(r.headers["set-cookie"]);
    expect(c).toMatch(/^__Host-aic_session=/);
    expect(c).toMatch(/Secure/);
    expect(c).toMatch(/Path=\//);
  });

  it("requires the CSRF token and an allowed origin for cookie writes", async () => {
    s = await startServer();
    const b = await login(s.app);
    const url = "/api/projects";
    const payload = { name: "P", slug: "p" };
    const noToken = await s.app.inject({ method: "POST", url, headers: { cookie: b.cookie, origin: ORIGIN, ...json }, payload });
    expect(noToken.statusCode).toBe(403);
    const badToken = await s.app.inject({ method: "POST", url, headers: b.headers({ "x-csrf-token": "x".repeat(43) }), payload });
    expect(badToken.statusCode).toBe(403);
    const evil = await s.app.inject({ method: "POST", url, headers: b.headers({ origin: "https://evil.example" }), payload });
    expect(evil.statusCode).toBe(403);
    const crossSite = await s.app.inject({ method: "POST", url, headers: b.headers({ "sec-fetch-site": "cross-site" }), payload });
    expect(crossSite.statusCode).toBe(403);
    const loginCross = await s.app.inject({ method: "POST", url: "/api/auth/login", headers: { ...json, origin: "https://evil.example" }, payload: { username: USER, password: PASSWORD } });
    expect(loginCross.statusCode).toBe(403);
    const ok = await s.app.inject({ method: "POST", url, headers: b.headers(), payload });
    expect(ok.statusCode).toBe(201);
  });

  it("accepts only JSON bodies (no text/plain or form CSRF)", async () => {
    s = await startServer();
    const b = await login(s.app);
    for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      const r = await s.app.inject({ method: "POST", url: "/api/projects", headers: b.headers({ "content-type": ct }), payload: '{"name":"P","slug":"p"}' });
      expect(r.statusCode, ct).toBe(415);
    }
  });

  it("expires idle sessions and logout revokes the cookie", async () => {
    s = await startServer();
    const b = await login(s.app);
    expect((await s.app.inject({ url: "/api/projects", headers: { cookie: b.cookie } })).statusCode).toBe(200);
    s.clock.t += 61 * 60_000;
    expect((await s.app.inject({ url: "/api/projects", headers: { cookie: b.cookie } })).statusCode).toBe(401);
    const b2 = await login(s.app);
    expect((await s.app.inject({ method: "POST", url: "/api/auth/logout", headers: b2.headers() })).statusCode).toBe(204);
    expect((await s.app.inject({ url: "/api/projects", headers: { cookie: b2.cookie } })).statusCode).toBe(401);
  });

  it("sends defensive headers", async () => {
    s = await startServer();
    const r = await s.app.inject("/api/health");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["x-frame-options"]).toBe("DENY");
    expect(String(r.headers["content-security-policy"])).toContain("default-src 'none'");
  });
});

describe("service principals and project isolation", () => {
  it("read-only tokens cannot write; only the owner creates projects; bad tokens fail", async () => {
    s = await startServer({ principals: (t) => [servicePrincipal(t, "reader", { projects: "*", scopes: ["read"] })] });
    const b = await login(s.app);
    const p1 = await createProject(s.app, b, "alpha");
    const p2 = await createProject(s.app, b, "beta");
    const h = { authorization: `Bearer ${s.tokens.reader}`, "content-type": "application/json" };
    const list = await s.app.inject({ url: "/api/projects", headers: h });
    expect(list.json().data.map((p: { id: string }) => p.id).sort()).toEqual([p1.id, p2.id].sort());
    expect((await s.app.inject({ method: "POST", url: `/api/projects/${p1.id}/sessions`, headers: h, payload: { title: "x" } })).statusCode).toBe(403);
    expect((await s.app.inject({ method: "POST", url: "/api/projects", headers: h, payload: { name: "x", slug: "x" } })).statusCode).toBe(403);
    for (const a of ["Bearer aic_nope", "Bearer ", "Basic abc", `Bearer ${s.tokens.reader}x`]) {
      expect((await s.app.inject({ url: "/api/projects", headers: { authorization: a } })).statusCode, a).toBe(401);
    }
  });

  it("a project-scoped token reaches only that project", async () => {
    // Pre-create the project with the store so its id is known before the token file is built.
    const boot = await startServer();
    const ob = await login(boot.app);
    const mine = await createProject(boot.app, ob, "mine");
    const theirs = await createProject(boot.app, ob, "theirs");
    const theirSession = await openSession(boot.app, ob, theirs.id);
    const mySession = await openSession(boot.app, ob, mine.id);
    // Rebuild the app on the same store with a scoped principal.
    const { buildApp } = await import("../src/app");
    const { ServicePrincipals } = await import("../src/auth/principals");
    const tokens: Record<string, string> = {};
    const entry = servicePrincipal(tokens, "bridge", { projects: [mine.id], scopes: ["read", "write"], kind: "agent" });
    const { app } = await buildApp({ config: boot.ctx.config, store: boot.store, principals: ServicePrincipals.fromJson([entry]) });
    await app.ready();
    s = boot;
    try {
      const h = { authorization: `Bearer ${tokens.bridge}`, "content-type": "application/json" };
      const list = await app.inject({ url: "/api/projects", headers: h });
      expect(list.json().data.map((p: { id: string }) => p.id)).toEqual([mine.id]);
      expect((await app.inject({ url: `/api/projects/${theirs.id}`, headers: h })).statusCode).toBe(404);
      expect((await app.inject({ url: `/api/projects/${theirs.id}/sessions/${theirSession.id}/messages`, headers: h })).statusCode).toBe(404);
      // Mixing an allowed project id with another project's session id finds nothing.
      expect((await app.inject({ url: `/api/projects/${mine.id}/sessions/${theirSession.id}/messages`, headers: h })).statusCode).toBe(404);
      const post = await app.inject({
        method: "POST",
        url: `/api/projects/${theirs.id}/sessions/${theirSession.id}/messages`,
        headers: h,
        payload: { kind: "chat", content: { type: "text", text: "hi" } },
      });
      expect(post.statusCode).toBe(404);
      const ok = await app.inject({
        method: "POST",
        url: `/api/projects/${mine.id}/sessions/${mySession.id}/messages`,
        headers: h,
        payload: { kind: "status", content: { type: "text", text: "working" } },
      });
      expect(ok.statusCode).toBe(201);
      expect(ok.json().sender).toEqual({ kind: "agent", id: "bridge" });
      expect((await app.inject({ method: "POST", url: `/api/projects/${mine.id}/brain/import`, headers: h, payload: {} })).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});

describe("messages", () => {
  it("sets sender from the identity, rejects spoofing, and is idempotent", async () => {
    s = await startServer();
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const sess = await openSession(s.app, b, p.id);
    const url = `/api/projects/${p.id}/sessions/${sess.id}/messages`;
    const spoof = await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { sender: { kind: "agent", id: "x" }, kind: "chat", content: { type: "text", text: "hi" } } });
    expect(spoof.statusCode).toBe(400);

    const id = newId("message");
    const body = { id, kind: "chat", content: { type: "text", text: "hello" } };
    const first = await s.app.inject({ method: "POST", url, headers: b.headers(), payload: body });
    expect(first.statusCode).toBe(201);
    expect(first.json().sender.kind).toBe("owner");
    expect(first.json().deliveryState).toBe("persisted");
    const retry = await s.app.inject({ method: "POST", url, headers: b.headers(), payload: body });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(first.json());
    const conflict = await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { ...body, content: { type: "text", text: "changed" } } });
    expect(conflict.statusCode).toBe(409);

    const list = await s.app.inject({ url, headers: { cookie: b.cookie } });
    expect(list.json().source).toBe("filestore");
    expect(list.json().data).toHaveLength(1);
  });

  it("only the owner may post system messages", async () => {
    s = await startServer({ principals: (t) => [servicePrincipal(t, "bridge", { projects: "*", scopes: ["read", "write"], kind: "agent" })] });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const sess = await openSession(s.app, b, p.id);
    const url = `/api/projects/${p.id}/sessions/${sess.id}/messages`;
    const h = { authorization: `Bearer ${s.tokens.bridge}`, "content-type": "application/json" };
    expect((await s.app.inject({ method: "POST", url, headers: h, payload: { kind: "system", content: { type: "text", text: "x" } } })).statusCode).toBe(403);
    expect((await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { kind: "system", content: { type: "text", text: "x" } } })).statusCode).toBe(201);
  });

  it("refuses messages in an archived project", async () => {
    s = await startServer();
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const sess = await openSession(s.app, b, p.id);
    await s.store.updateProject(p.id as never, { status: "archived" }, { kind: "owner", id: "owner" });
    const r = await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/sessions/${sess.id}/messages`, headers: b.headers(), payload: { kind: "chat", content: { type: "text", text: "late" } } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("conflict");
  });

  it("validates ids and bodies", async () => {
    s = await startServer();
    const b = await login(s.app);
    expect((await s.app.inject({ url: "/api/projects/../../etc", headers: { cookie: b.cookie } })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await s.app.inject({ url: "/api/projects/prj_bad", headers: { cookie: b.cookie } })).statusCode).toBe(400);
    const big = await s.app.inject({ method: "POST", url: "/api/projects", headers: b.headers(), payload: JSON.stringify({ name: "x".repeat(300 * 1024), slug: "x" }) });
    expect(big.statusCode).toBe(413);
    const badJson = await s.app.inject({ method: "POST", url: "/api/projects", headers: b.headers(), payload: "{" });
    expect(badJson.statusCode).toBe(400);
  });
});
