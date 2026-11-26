import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { githubRepoFromUri, parseRepo, summarize } from "../src/github/client";
import { createProject, login, servicePrincipal, startServer, type TestServer } from "./helpers";

let s: TestServer | null = null;
const dirs: string[] = [];
const savedPath = process.env.PATH;
afterEach(async () => {
  await s?.close();
  s = null;
  process.env.PATH = savedPath;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tmp() {
  const d = await mkdtemp(path.join(os.tmpdir(), "aic-rt-"));
  dirs.push(d);
  return d;
}

async function fakeBin(dir: string, name: string, out: string, code = 0) {
  const p = path.join(dir, name);
  await writeFile(p, `#!/bin/sh\necho "${out}"\nexit ${code}\n`);
  await chmod(p, 0o755);
}

describe("runtime registry", () => {
  it("detects CLIs on PATH, checks health, and assigns only providers that can fill the role", async () => {
    const bin = await tmp();
    await fakeBin(bin, "claude", "2.1.0 (Claude Code)");
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    s = await startServer({ principals: (t) => [servicePrincipal(t, "bridge", { projects: "*", scopes: ["read", "write"], kind: "agent" })] });
    const b = await login(s.app);
    const r = await s.app.inject({ url: "/api/runtimes", headers: { cookie: b.cookie } });
    expect(r.statusCode).toBe(200);
    const reg = r.json().data;
    const claude = reg.providers.find((p: { id: string }) => p.id === "claude-code");
    expect(claude).toMatchObject({ configured: true, auth: "native-login", version: "2.1.0 (Claude Code)", health: { state: "ok" } });
    expect(claude.roles).toEqual(["advisor", "orchestrator", "worker"]);
    expect(reg.providers.find((p: { id: string }) => p.id === "codex")).toMatchObject({ configured: false, health: { state: "unknown" } });
    expect(reg.assignments).toEqual({});

    // Service tokens never see or change runtimes.
    expect((await s.app.inject({ url: "/api/runtimes", headers: { authorization: `Bearer ${s.tokens.bridge}` } })).statusCode).toBe(403);

    const put = (role: string, body: Record<string, unknown>) => s!.app.inject({ method: "PUT", url: `/api/runtimes/assignments/${role}`, headers: b.headers(), payload: body });
    expect((await put("advisor", { providerId: "claude-code", model: "opus" })).statusCode).toBe(200);
    expect(await s.ctx.runtimes.assignmentFor("advisor")).toMatchObject({ providerId: "claude-code", model: "opus" });
    // openai-api can only advise; codex is not installed; bad role names are refused.
    expect((await put("orchestrator", { providerId: "openai-api" })).statusCode).toBe(409);
    expect((await put("advisor", { providerId: "codex" })).statusCode).toBe(409);
    expect((await put("Bad Role", { providerId: "claude-code" })).statusCode).toBe(400);
    // "default" is stored as null (the runtime's own default), and the switch is read without restart.
    expect((await put("advisor", { providerId: "claude-code", model: "default" })).json().model).toBeNull();
    expect((await s.ctx.runtimes.assignmentFor("advisor"))?.model).toBeNull();
    expect((await s.app.inject({ method: "DELETE", url: "/api/runtimes/assignments/advisor", headers: b.headers() })).statusCode).toBe(204);
    expect(await s.ctx.runtimes.assignmentFor("advisor")).toBeNull();

    await fakeBin(bin, "claude", "broken", 3);
    const t = await s.app.inject({ method: "POST", url: "/api/runtimes/claude-code/test", headers: b.headers() });
    expect(t.json()).toMatchObject({ state: "failing" });
  });

  it("checks an API provider with a referenced key file and never returns the key", async () => {
    const d = await tmp();
    const keyFile = path.join(d, "anthropic.key");
    await writeFile(keyFile, "sk-ant-test-secret-value-123456\n", { mode: 0o600 });
    const seen: Array<{ url: string; key: string | null }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, key: new Headers(init.headers).get("x-api-key") });
      return new Response(JSON.stringify({ data: [{ id: "claude-opus-5-5", display_name: "Opus 5.5" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    s = await startServer({ runtimesFile: { providers: { "anthropic-api": { keyFile } } }, fetch: fakeFetch });
    const b = await login(s.app);
    const t = await s.app.inject({ method: "POST", url: "/api/runtimes/anthropic-api/test", headers: b.headers() });
    expect(t.json()).toMatchObject({ state: "ok" });
    expect(seen).toEqual([{ url: "https://api.anthropic.com/v1/models?limit=100", key: "sk-ant-test-secret-value-123456" }]);
    const list = await s.app.inject({ url: "/api/runtimes", headers: { cookie: b.cookie } });
    expect(list.body).not.toContain("sk-ant-test");
    const api = list.json().data.providers.find((p: { id: string }) => p.id === "anthropic-api");
    expect(api).toMatchObject({ configured: true, auth: "api-key-ref" });
    expect(api.models.map((m: { id: string }) => m.id)).toEqual(["default", "claude-opus-5-5"]);

    // A readable-by-others key file is refused.
    await chmod(keyFile, 0o644);
    expect((await s.app.inject({ method: "POST", url: "/api/runtimes/anthropic-api/test", headers: b.headers() })).json()).toMatchObject({ state: "failing" });
  });
});

describe("github helpers", () => {
  it("parses only github.com source URIs and safe repo names", () => {
    expect(githubRepoFromUri("https://github.com/imodar/aiCommander.git")).toBe("imodar/aiCommander");
    expect(githubRepoFromUri("git@github.com:imodar/plusINTRANET.git")).toBe("imodar/plusINTRANET");
    expect(githubRepoFromUri("https://evil.example/github.com/a/b")).toBeNull();
    expect(githubRepoFromUri("https://github.com/a/b/../../x")).toBeNull();
    expect(() => parseRepo("a/../b")).toThrow();
    expect(() => parseRepo("a/b?x=1")).toThrow();
    expect(summarize([])).toMatchObject({ state: "none" });
    expect(summarize([{ name: "ci", kind: "check-run", status: "completed", conclusion: "failure", url: null }])).toMatchObject({ state: "failure", failing: ["ci"] });
  });
});

describe("github routes", () => {
  const SHA = "c".repeat(40);
  function fakeGitHub() {
    const calls: Array<{ path: string; method: string; auth: string | null }> = [];
    const f = (async (url: string, init: RequestInit) => {
      const u = new URL(url);
      calls.push({ path: u.pathname + u.search, method: init.method ?? "GET", auth: new Headers(init.headers).get("authorization") });
      const json = (b: unknown, h: Record<string, string> = {}) => new Response(JSON.stringify(b), { status: 200, headers: { "x-ratelimit-remaining": "4999", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "1795700000", ...h } });
      const repo = { full_name: "imodar/aiCommander", private: true, default_branch: "main", description: "Commander", pushed_at: "2026-11-26T10:00:00Z", html_url: "https://github.com/imodar/aiCommander", open_issues_count: 11 };
      switch (u.pathname) {
        case "/user": return json({ login: "modar-bot" }, { "x-oauth-scopes": "repo, read:org" });
        case "/user/repos": return json([repo]);
        case "/repos/imodar/aiCommander": return json(repo);
        case "/repos/imodar/aiCommander/pulls": return json([{ number: 20, title: "Add things", user: { login: "imodar" }, draft: false, head: { ref: "feat/x", sha: SHA }, base: { ref: "main" }, updated_at: "2026-11-26T12:00:00Z", html_url: "https://github.com/imodar/aiCommander/pull/20" }]);
        case `/repos/imodar/aiCommander/commits/${SHA}/check-runs`: return json({ check_runs: [{ name: "test", status: "completed", conclusion: "success", html_url: "https://x" }] });
        case `/repos/imodar/aiCommander/commits/${SHA}/status`: return json({ statuses: [{ context: "lint", state: "pending", target_url: null }] });
        case "/repos/imodar/aiCommander/commits/main": return json({ sha: SHA });
        default: return new Response("{}", { status: 404 });
      }
    }) as unknown as typeof fetch;
    return { f, calls };
  }

  it("serves read-only views from a token file, owner-only, and a project's repo panel", async () => {
    const d = await tmp();
    const tokenFile = path.join(d, "gh.token");
    await writeFile(tokenFile, "ghp_testtokenvalue000000000000000000000000\n", { mode: 0o600 });
    const gh = fakeGitHub();
    s = await startServer({
      config: { github: { mode: "token", tokenFile, apiUrl: "https://api.github.com" } },
      fetch: gh.f,
      principals: (t) => [servicePrincipal(t, "reader", { projects: "*", scopes: ["read"], kind: "agent" })],
    });
    const b = await login(s.app);
    const st = await s.app.inject({ url: "/api/github/status", headers: { cookie: b.cookie } });
    expect(st.json()).toMatchObject({ capability: "supported", source: "adapter:github", data: { mode: "token", account: "modar-bot", scopes: ["repo", "read:org"] } });
    expect(st.body).not.toContain("ghp_");
    expect((await s.app.inject({ url: "/api/github/status", headers: { authorization: `Bearer ${s.tokens.reader}` } })).statusCode).toBe(403);
    expect((await s.app.inject({ url: "/api/github/repos", headers: { cookie: b.cookie } })).json().data[0]).toMatchObject({ fullName: "imodar/aiCommander", openIssues: 11 });

    const pulls = (await s.app.inject({ url: "/api/github/repos/imodar/aiCommander/pulls", headers: { cookie: b.cookie } })).json().data;
    expect(pulls[0]).toMatchObject({ number: 20, author: "imodar", checks: { state: "pending", total: 2, pending: ["lint"] } });
    expect((await s.app.inject({ url: "/api/github/repos/imodar/..%2F..%2Fuser/pulls", headers: { cookie: b.cookie } })).statusCode).toBe(400);

    const p = await createProject(s.app, b, "cmd", [{ kind: "git", uri: "https://github.com/imodar/aiCommander.git", readOnly: true }]);
    const panel = await s.app.inject({ url: `/api/projects/${p.id}/github`, headers: { authorization: `Bearer ${s.tokens.reader}` } });
    expect(panel.statusCode).toBe(200);
    expect(panel.json().data).toMatchObject({ repo: { fullName: "imodar/aiCommander" }, defaultBranchChecks: { sha: SHA } });
    const none = await createProject(s.app, b, "local", []);
    expect((await s.app.inject({ url: `/api/projects/${none.id}/github`, headers: { cookie: b.cookie } })).json()).toMatchObject({ data: null, capability: "unsupported" });

    // Every outbound call is a GET (no writes), with the token, cached on repeat.
    expect(gh.calls.every((c) => c.method === "GET" && c.auth === "Bearer ghp_testtokenvalue000000000000000000000000")).toBe(true);
    const before = gh.calls.length;
    await s.app.inject({ url: "/api/github/repos", headers: { cookie: b.cookie } });
    expect(gh.calls.length).toBe(before);
  });

  it("reports disabled when GitHub is not configured", async () => {
    s = await startServer();
    const b = await login(s.app);
    expect((await s.app.inject({ url: "/api/github/status", headers: { cookie: b.cookie } })).json()).toMatchObject({ data: null, capability: "disabled" });
  });
});
