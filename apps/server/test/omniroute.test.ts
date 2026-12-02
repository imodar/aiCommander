import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { advisorFor, orchestratorFor } from "@aicommander/relay";
import { omniRouteUrl } from "../src/runtimes/registry";
import type { MemberRunner } from "../src/team/service";
import { createProject, login, startServer, type TestServer } from "./helpers";

/*
 * OmniRoute as a provider: deploy/account installs OmniRoute beside Commander (loopback,
 * free models only) and writes Commander's key to OMNIROUTE_KEY_FILE. Commander then shows
 * a read-only "system-omniroute" account and runs Claude Code against it.
 */

let s: TestServer | null = null;
const dirs: string[] = [];
const saved = { url: process.env.OMNIROUTE_URL, file: process.env.OMNIROUTE_KEY_FILE, env: process.env.OMNIROUTE_ENV_FILE };
afterEach(async () => {
  await s?.close();
  s = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  for (const [k, v] of [["OMNIROUTE_URL", saved.url], ["OMNIROUTE_KEY_FILE", saved.file], ["OMNIROUTE_ENV_FILE", saved.env]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const KEY = "sk-3eb0c3ef6cf0e07b-9d7290-427bf50a";
const FREE_ENV = {
  ANTHROPIC_AUTH_TOKEN: KEY,
  ANTHROPIC_BASE_URL: "http://127.0.0.1:20128",
  ANTHROPIC_MODEL: "auto/coding:free",
  ANTHROPIC_DEFAULT_OPUS_MODEL: "auto/coding:free",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "auto/coding:free",
  ANTHROPIC_DEFAULT_HAIKU_MODEL: "auto/coding:free",
  ANTHROPIC_SMALL_FAST_MODEL: "auto/coding:free",
};
const caps = { sendMessage: "supported", streamEvents: "supported", resume: "supported", cancel: "supported" } as const;

/** Fake OmniRoute: /v1/models needs the key and lists its free routes. */
function fakeOmniRoute(seen: string[] = []) {
  return (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const auth = new Headers(init.headers).get("authorization") ?? "";
    seen.push(`${u.host}${u.pathname} ${auth ? "auth" : "anon"}`);
    if (u.host !== "127.0.0.1:20128") return new Response("{}", { status: 404 });
    if (u.pathname === "/v1/models") {
      if (auth !== `Bearer ${KEY}`) return new Response("{}", { status: 401 });
      return Response.json({ object: "list", data: [{ id: "auto/coding:free" }, { id: "auto" }, { id: "groq/openai/gpt-oss-120b" }] });
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
}

/** Fake OmniRoute management API: password sign-in, then provider connections. */
function fakeOmniAdmin(state: { conns: Array<Record<string, unknown>>; posted: unknown[]; failNext?: boolean }) {
  return (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const signedIn = new Headers(init.headers).get("cookie") === "auth_token=jwt123";
    if (u.pathname === "/api/auth/login") {
      const ok = JSON.parse(String(init.body)).password === "dash-pass-1";
      return ok ? new Response('{"success":true}', { headers: { "set-cookie": "auth_token=jwt123; Path=/; HttpOnly" } }) : new Response("{}", { status: 401 });
    }
    if (!signedIn) return new Response("{}", { status: 401 });
    if (u.pathname === "/api/providers" && method === "GET") return Response.json({ connections: state.conns });
    if (u.pathname === "/api/providers" && method === "POST") {
      const b = JSON.parse(String(init.body));
      state.posted.push(b);
      const c = { id: "06f20395-99b5-46d6-8ecb-b2b4e1b4547b", provider: b.provider, name: b.name, isActive: false, testStatus: "unknown", apiKey: "gsk_****3456" };
      state.conns.push(c);
      return Response.json({ connection: c }, { status: 201 });
    }
    const m = /^\/api\/providers\/([^/]+)(\/test)?$/.exec(u.pathname);
    if (m && m[2] && method === "POST") {
      Object.assign(state.conns.find((c) => c.id === m[1])!, state.failNext ? { isActive: false, testStatus: "error", lastError: "Invalid API key" } : { isActive: true, testStatus: "ok" });
      state.failNext = false;
      return Response.json({ valid: true });
    }
    if (m && method === "DELETE") {
      const i = state.conns.findIndex((c) => c.id === m[1]);
      if (i < 0) return new Response("{}", { status: 404 });
      state.conns.splice(i, 1);
      return Response.json({ ok: true });
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
}

async function tmp(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), "aic-omni-"));
  dirs.push(d);
  return d;
}

async function fakeClaude(): Promise<string> {
  const p = path.join(await tmp(), "claude");
  await writeFile(p, "#!/bin/sh\necho '2.1.0 (Claude Code)'\n");
  await chmod(p, 0o755);
  return p;
}

/** Points Commander at a key file the way deploy/account's paths.env does. */
async function keyFile(mode = 0o600): Promise<string> {
  const f = path.join(await tmp(), "omniroute-api-key");
  await writeFile(f, `${KEY}\n`, { mode });
  await chmod(f, mode);
  process.env.OMNIROUTE_URL = "http://127.0.0.1:20128";
  process.env.OMNIROUTE_KEY_FILE = f;
  return f;
}

describe("OmniRoute provider", () => {
  it("is not configured and shows no account until the server holds OmniRoute's key file", async () => {
    process.env.OMNIROUTE_KEY_FILE = path.join(os.tmpdir(), "no-such-omniroute-key");
    s = await startServer({ secrets: true, fetch: fakeOmniRoute(), runtimesFile: { providers: { omniroute: { command: await fakeClaude() } }, mcpCommands: [] } });
    const b = await login(s.app);
    const reg = (await s.app.inject({ url: "/api/runtimes", headers: { cookie: b.cookie } })).json().data;
    expect(reg.providers.find((p: { id: string }) => p.id === "omniroute")).toMatchObject({ configured: false, vendor: "omniroute", auth: "api-key-ref" });
    const accs = (await s.app.inject({ url: "/api/accounts", headers: { cookie: b.cookie } })).json();
    expect(JSON.stringify(accs)).not.toContain("system-omniroute");
    const t = await s.app.inject({ method: "POST", url: "/api/runtimes/omniroute/test", headers: b.headers() });
    expect(t.json().detail).toMatch(/OmniRoute is not installed/);
  });

  it("shows a read-only account from the key file, checks it, offers free routes, and never returns the key", async () => {
    await keyFile();
    const seen: string[] = [];
    s = await startServer({ secrets: true, fetch: fakeOmniRoute(seen), runtimesFile: { providers: { omniroute: { command: await fakeClaude() } }, mcpCommands: [] } });
    const b = await login(s.app);

    const accs = (await s.app.inject({ url: "/api/accounts", headers: { cookie: b.cookie } })).json().data;
    const omni = accs.accounts.find((a: { id: string }) => a.id === "system-omniroute");
    expect(omni).toMatchObject({ kind: "omniroute-key", profile: "system", hasSecret: true });
    // It cannot be added, edited or removed through the API.
    expect((await s.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "omniroute-key", label: "x", secret: KEY } })).statusCode).toBe(400);
    expect((await s.app.inject({ method: "PATCH", url: "/api/accounts/system-omniroute", headers: b.headers(), payload: { secret: "sk-another-key-value" } })).statusCode).toBe(409);
    expect((await s.app.inject({ method: "DELETE", url: "/api/accounts/system-omniroute", headers: b.headers() })).statusCode).toBe(409);

    const checked = (await s.app.inject({ method: "POST", url: "/api/accounts/system-omniroute/check", headers: b.headers() })).json();
    expect(checked.status).toMatchObject({ state: "ok", detail: "3 models listed" });
    expect(seen).toContain("127.0.0.1:20128/v1/models auth");

    let reg = (await s.app.inject({ url: "/api/runtimes", headers: { cookie: b.cookie } })).json().data;
    expect(reg.providers.find((p: { id: string }) => p.id === "omniroute")).toMatchObject({ configured: true, kind: "cli", roles: ["advisor", "orchestrator", "worker"], accounts: [{ id: "system-omniroute" }] });
    expect(reg.providers.find((p: { id: string }) => p.id === "omniroute").billedSeparately).toBeUndefined();

    const t = await s.app.inject({ method: "POST", url: "/api/runtimes/omniroute/test", headers: b.headers() });
    expect(t.json()).toMatchObject({ state: "ok", detail: "Claude Code starts; 3 models listed" });
    reg = (await s.app.inject({ url: "/api/runtimes", headers: { cookie: b.cookie } })).json().data;
    expect(reg.providers.find((p: { id: string }) => p.id === "omniroute").models.map((m: { id: string }) => m.id)).toEqual(["default", "auto/coding:free", "auto", "groq/openai/gpt-oss-120b"]);
    expect(JSON.stringify(reg)).not.toContain(KEY);
    expect(JSON.stringify(accs)).not.toContain(KEY);

    // Choosing OmniRoute uses its own key and sends every model alias to the free route.
    const put = await s.app.inject({ method: "PUT", url: "/api/runtimes/assignments/orchestrator", headers: b.headers(), payload: { providerId: "omniroute", model: "default" } });
    expect(put.json()).toMatchObject({ providerId: "omniroute", model: null, accountId: "system-omniroute" });
    expect(await s.ctx.runtimes.envFor("orchestrator")).toEqual(FREE_ENV);
  });

  it("refuses a key file others can read", async () => {
    await keyFile(0o644);
    s = await startServer({ secrets: true, fetch: fakeOmniRoute(), runtimesFile: { providers: { omniroute: { command: await fakeClaude() } }, mcpCommands: [] } });
    const b = await login(s.app);
    const checked = (await s.app.inject({ method: "POST", url: "/api/accounts/system-omniroute/check", headers: b.headers() })).json();
    expect(checked.status).toMatchObject({ state: "failing", detail: expect.stringContaining("chmod 600") });
  });

  it("runs a team member on OmniRoute's free route, on this server only", async () => {
    await keyFile();
    const runs: { env: Record<string, string>; model: string | null }[] = [];
    const runner: MemberRunner = ({ member, env }) => ({
      runtime: "claude-code",
      status: () => ({ runtime: "claude-code", state: "ready", capabilities: caps }),
      run: async () => (runs.push({ env, model: member.model }), { ok: true, text: "done for free", nativeSessionId: null, toolUses: [] }),
    });
    s = await startServer({ secrets: true, memberRunner: runner, fetch: fakeOmniRoute() });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const res = await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/members`, headers: b.headers(), payload: { members: [{ name: "free-coder", accountId: "system-omniroute", model: null, role: "coding" }] } });
    expect(res.statusCode).toBe(200);
    await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/tasks`, headers: b.headers(), payload: { title: "Write tests", assignee: "free-coder" } });
    for (let i = 0; i < 100 && runs.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(runs[0]?.env).toEqual(FREE_ENV);
  });

  it("the relay builds Claude Code for OmniRoute only with its key and model settings", () => {
    const a = { providerId: "omniroute", model: null, accountId: "system-omniroute" };
    const none = { env: {}, mcpServers: {} };
    expect(orchestratorFor(a, {}, none)).toMatch(/OmniRoute is not ready/);
    expect(advisorFor(a, {}, none)).toMatch(/OmniRoute is not ready/);
    const extras = { env: { ...FREE_ENV, CLAUDE_CONFIG_DIR: "/x", ANTHROPIC_API_KEY: "leak" }, mcpServers: {} };
    const o = orchestratorFor(a, { PATH: "/bin" }, extras);
    expect(typeof o).not.toBe("string");
    // Orchestrator runs keep memory in Commander (CLAUDE_CODE_DISABLE_AUTO_MEMORY, since #46).
    expect((o as unknown as { cfg: { env: Record<string, string> } }).cfg.env).toEqual({ PATH: "/bin", ...FREE_ENV, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    expect(typeof advisorFor(a, {}, extras)).not.toBe("string");
  });

  it("only accepts an OmniRoute address on this server", () => {
    const file = { providers: {}, mcpCommands: [] };
    expect(omniRouteUrl(file, { OMNIROUTE_URL: "http://127.0.0.1:20999" })).toBe("http://127.0.0.1:20999");
    expect(omniRouteUrl(file, {})).toBe("http://127.0.0.1:20128");
    expect(() => omniRouteUrl(file, { OMNIROUTE_URL: "https://example.com" })).toThrow(/on this server/);
    expect(() => omniRouteUrl(file, { OMNIROUTE_URL: "http://10.0.0.5:20128" })).toThrow();
  });

  it("adds a free provider key to OmniRoute, lists and removes it, and never returns the key", async () => {
    const envFile = path.join(await tmp(), "omniroute.env");
    await writeFile(envFile, "INITIAL_PASSWORD=dash-pass-1\nPORT=20128\n", { mode: 0o600 });
    process.env.OMNIROUTE_ENV_FILE = envFile;
    process.env.OMNIROUTE_URL = "http://127.0.0.1:20128";
    const state = { conns: [] as Array<Record<string, unknown>>, posted: [] as unknown[], failNext: false };
    s = await startServer({ secrets: true, fetch: fakeOmniAdmin(state) });
    const b = await login(s.app);

    expect((await s.app.inject({ url: "/api/omniroute/providers", headers: { cookie: b.cookie } })).json()).toEqual({ installed: true, connections: [] });
    // Only the free, official API-key providers can be added; a subscription provider is refused.
    expect((await s.app.inject({ method: "POST", url: "/api/omniroute/providers", headers: b.headers(), payload: { provider: "claude", apiKey: "sk-ant-whatever-123" } })).statusCode).toBe(400);
    const add = await s.app.inject({ method: "POST", url: "/api/omniroute/providers", headers: b.headers(), payload: { provider: "groq", apiKey: "gsk_fakefakefake123456" } });
    expect(add.statusCode).toBe(201);
    expect(add.json()).toMatchObject({ provider: "groq", active: true, test: "ok" });
    expect(state.posted).toEqual([{ provider: "groq", apiKey: "gsk_fakefakefake123456", name: "groq (free, from Commander)" }]);
    const list = (await s.app.inject({ url: "/api/omniroute/providers", headers: { cookie: b.cookie } })).json();
    expect(list.connections).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain("gsk_");
    expect((await s.app.inject({ method: "DELETE", url: `/api/omniroute/providers/${list.connections[0].id}`, headers: b.headers() })).statusCode).toBe(204);
    expect(state.conns).toHaveLength(0);

    // A key the provider refuses is removed again and reported.
    state.failNext = true;
    const refused = await s.app.inject({ method: "POST", url: "/api/omniroute/providers", headers: b.headers(), payload: { provider: "gemini", apiKey: "AIzaFakeFakeFake12345" } });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toBe("gemini did not accept this key (Invalid API key); nothing was saved");
    expect(state.conns).toHaveLength(0);

    // A wrong dashboard password says what to fix.
    await writeFile(envFile, "INITIAL_PASSWORD=old\n", { mode: 0o600 });
    const bad = await s.app.inject({ url: "/api/omniroute/providers", headers: { cookie: b.cookie } });
    expect(bad.statusCode).toBe(409);
    expect(bad.json().error.message).toMatch(/INITIAL_PASSWORD/);
  });

  it("reports OmniRoute as not installed when its settings file is missing", async () => {
    process.env.OMNIROUTE_ENV_FILE = path.join(os.tmpdir(), "no-such-omniroute.env");
    s = await startServer({ secrets: true, fetch: fakeOmniRoute() });
    const b = await login(s.app);
    expect((await s.app.inject({ url: "/api/omniroute/providers", headers: { cookie: b.cookie } })).json()).toEqual({ installed: false, connections: [] });
    expect((await s.app.inject({ method: "POST", url: "/api/omniroute/providers", headers: b.headers(), payload: { provider: "groq", apiKey: "gsk_fakefakefake123456" } })).statusCode).toBe(409);
  });
});
