import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loginFailureReason, parseLoginOutput } from "../src/accounts/service";
import { SecretVault } from "../src/accounts/vault";
import { login, servicePrincipal, startServer, type TestServer } from "./helpers";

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
  const d = await mkdtemp(path.join(os.tmpdir(), "aic-acc-"));
  dirs.push(d);
  return d;
}

async function script(dir: string, name: string, body: string) {
  const p = path.join(dir, name);
  await writeFile(p, body);
  await chmod(p, 0o755);
  return p;
}

const GOOD_GH = "ghp_goodTokenValue1234567890";
const GOOD_KEY = "sk-ant-goodKeyValue-1234567890";

/** Fake GitHub and Anthropic: accepts only the good credentials. */
function fakeFetch(seen: string[] = []) {
  return (async (url: string, init: RequestInit = {}) => {
    const h = new Headers(init.headers);
    seen.push(`${init.method ?? "GET"} ${url} ${h.get("authorization") ?? h.get("x-api-key") ?? ""}`);
    const u = new URL(url);
    if (u.hostname === "api.github.com") {
      if (h.get("authorization") !== `Bearer ${GOOD_GH}`) return new Response("{}", { status: 401 });
      if (u.pathname === "/user") return new Response(JSON.stringify({ login: "modar-bot" }), { status: 200, headers: { "x-oauth-scopes": "repo:status, read:org" } });
      if (u.pathname === "/user/repos") return new Response(JSON.stringify([{ full_name: "imodar/aiCommander", private: true, default_branch: "main", html_url: "https://github.com/imodar/aiCommander", open_issues_count: 2 }]), { status: 200 });
    }
    if (u.hostname === "api.anthropic.com") {
      if (h.get("x-api-key") !== GOOD_KEY) return new Response("{}", { status: 401 });
      return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-5-5", display_name: "Sonnet 5.5" }] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
}

async function allFiles(dir: string): Promise<string> {
  let text = "";
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) text += await readFile(path.join(e.parentPath, e.name), "latin1");
  }
  return text;
}

describe("secret vault", () => {
  it("encrypts with the id bound, refuses a store inside the data root or with loose permissions", async () => {
    const d = await tmp();
    await mkdir(path.join(d, "data"), { mode: 0o700 });
    await mkdir(path.join(d, "sec"), { mode: 0o700 });
    const v = await SecretVault.open(path.join(d, "sec"), path.join(d, "data"));
    await v.put("acc_1", "plain-secret-value");
    expect(await v.get("acc_1")).toBe("plain-secret-value");
    expect(await allFiles(path.join(d, "sec"))).not.toContain("plain-secret-value");
    // A blob moved to another id does not decrypt (the id is the AAD).
    await writeFile(path.join(d, "sec", "vault", "acc_2.json"), await readFile(path.join(d, "sec", "vault", "acc_1.json")));
    await expect(v.get("acc_2")).rejects.toThrow();
    // Re-opening reuses the same key.
    expect(await (await SecretVault.open(path.join(d, "sec"), path.join(d, "data"))).get("acc_1")).toBe("plain-secret-value");

    await mkdir(path.join(d, "data", "secrets"), { mode: 0o700 });
    await expect(SecretVault.open(path.join(d, "data", "secrets"), path.join(d, "data"))).rejects.toThrow(/outside/);
    await mkdir(path.join(d, "loose"), { mode: 0o755 });
    await chmod(path.join(d, "loose"), 0o755);
    await expect(SecretVault.open(path.join(d, "loose"), path.join(d, "data"))).rejects.toThrow(/chmod 700/);
  });
});

describe("accounts", () => {
  it("without a secret store: lists the machine's own sign-ins and refuses to store secrets", async () => {
    s = await startServer();
    const b = await login(s.app);
    const r = (await s.app.inject({ url: "/api/accounts", headers: { cookie: b.cookie } })).json();
    expect(r.capability).toBe("disabled");
    expect(r.data.storeConfigured).toBe(false);
    expect(r.data.accounts.map((a: { id: string }) => a.id)).toEqual(["system-claude", "system-codex"]);
    const post = await s.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "github-token", label: "bot", secret: GOOD_GH } });
    expect(post.statusCode).toBe(409);
  });

  it("GitHub token: verified before storing, encrypted, never returned, backs the GitHub views, owner only", async () => {
    const seen: string[] = [];
    s = await startServer({ secrets: true, fetch: fakeFetch(seen), principals: (t) => [servicePrincipal(t, "bridge", { projects: "*", scopes: ["read", "write"] })] });
    const b = await login(s.app);
    const add = (secret: string) => s!.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "github-token", label: "modar-bot", secret } });

    expect((await s.app.inject({ url: "/api/github/status", headers: { cookie: b.cookie } })).json().capability).toBe("disabled");
    const bad = await add("ghp_wrongTokenValue123456789");
    expect(bad.statusCode).toBe(400);
    expect(bad.body).not.toContain("ghp_wrong");
    expect((await s.app.inject({ url: "/api/accounts", headers: { cookie: b.cookie } })).json().data.accounts).toHaveLength(2);

    const ok = await add(GOOD_GH);
    expect(ok.statusCode).toBe(201);
    const acc = ok.json();
    expect(acc).toMatchObject({ kind: "github-token", hasSecret: true, active: true, status: { state: "ok", identity: "modar-bot" } });
    const list = await s.app.inject({ url: "/api/accounts", headers: { cookie: b.cookie } });
    for (const body of [ok.body, list.body]) expect(body).not.toContain(GOOD_GH);
    expect(await allFiles(s.root)).not.toContain(GOOD_GH);

    // The GitHub views now use the stored token.
    const st = (await s.app.inject({ url: "/api/github/status", headers: { cookie: b.cookie } })).json();
    expect(st).toMatchObject({ capability: "supported", data: { mode: "token", account: "modar-bot" } });
    expect((await s.app.inject({ url: "/api/github/repos", headers: { cookie: b.cookie } })).json().data[0].fullName).toBe("imodar/aiCommander");
    expect(seen.some((x) => x.startsWith("GET https://api.github.com/user/repos"))).toBe(true);
    expect(seen.every((x) => x.startsWith("GET "))).toBe(true);

    // Service tokens cannot list, add or remove accounts; unknown ids are 404.
    const bearer = { authorization: `Bearer ${s.tokens.bridge}` };
    expect((await s.app.inject({ url: "/api/accounts", headers: bearer })).statusCode).toBe(403);
    expect((await s.app.inject({ method: "POST", url: "/api/accounts", headers: { ...bearer, "content-type": "application/json" }, payload: { kind: "github-token", label: "x", secret: GOOD_GH } })).statusCode).toBe(403);
    expect((await s.app.inject({ method: "DELETE", url: "/api/accounts/acc_0000000000000000", headers: b.headers() })).statusCode).toBe(404);

    // Rotating to a rejected token keeps the old one; removing turns GitHub off again.
    expect((await s.app.inject({ method: "PATCH", url: `/api/accounts/${acc.id}`, headers: b.headers(), payload: { secret: "ghp_wrongTokenValue123456789" } })).statusCode).toBe(400);
    expect(await s.ctx.accounts.secretOf(acc.id)).toBe(GOOD_GH);
    expect((await s.app.inject({ method: "DELETE", url: `/api/accounts/${acc.id}`, headers: b.headers() })).statusCode).toBe(204);
    expect((await s.app.inject({ url: "/api/github/status", headers: { cookie: b.cookie } })).json().capability).toBe("disabled");
    expect((await s.app.inject({ method: "DELETE", url: "/api/accounts/system-claude", headers: b.headers() })).statusCode).toBe(409);
  });

  it("API key account: verified, backs the runtime, assignable, env resolved server-side only", async () => {
    s = await startServer({ secrets: true, fetch: fakeFetch() });
    const b = await login(s.app);
    expect((await s.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "anthropic-api-key", label: "work", secret: "sk-ant-badKeyValue-000000" } })).statusCode).toBe(400);
    const acc = (await s.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "anthropic-api-key", label: "work", secret: GOOD_KEY } })).json();
    expect(acc.status.state).toBe("ok");
    const reg = (await s.app.inject({ url: "/api/runtimes", headers: { cookie: b.cookie } })).json().data;
    const api = reg.providers.find((p: { id: string }) => p.id === "anthropic-api");
    expect(api).toMatchObject({ configured: true, accounts: [{ id: acc.id, label: "work", state: "ok" }] });
    expect(JSON.stringify(reg)).not.toContain(GOOD_KEY);
    const t = await s.app.inject({ method: "POST", url: "/api/runtimes/anthropic-api/test", headers: b.headers() });
    expect(t.json()).toMatchObject({ state: "ok" });

    const put = await s.app.inject({ method: "PUT", url: "/api/runtimes/assignments/worker", headers: b.headers(), payload: { providerId: "anthropic-api", model: null, accountId: acc.id } });
    expect(put.json()).toMatchObject({ providerId: "anthropic-api", accountId: acc.id });
    expect(await s.ctx.runtimes.envFor("worker")).toEqual({ ANTHROPIC_API_KEY: GOOD_KEY });
    // An account of the wrong kind cannot be assigned.
    expect((await s.app.inject({ method: "PUT", url: "/api/runtimes/assignments/advisor", headers: b.headers(), payload: { providerId: "openai-api", model: null, accountId: acc.id } })).statusCode).toBe(409);
  });

  it("Claude and Codex accounts sign in with the CLI's own login in a private profile", async () => {
    const bin = await tmp();
    // Fake claude: status reads the profile, login prints an untrusted URL then the official one, then waits for the code.
    await script(
      bin,
      "claude",
      `#!/bin/sh
D="\${CLAUDE_CONFIG_DIR:-$HOME/.claude-test-none}"
case "$1 $2" in
  "auth status") if [ -f "$D/ok" ]; then echo '{"loggedIn": true, "authMethod": "claude.ai"}'; else echo '{"loggedIn": false}'; exit 1; fi ;;
  "auth logout") rm -f "$D/ok" ;;
  "auth login")
    echo "see https://evil.example/phish?x=1"
    echo "If the browser didn't open, visit:"
    echo "https://claude.ai/oauth/authorize?code=true&state=abc"
    printf "Paste code here if prompted > "
    read code
    if [ "$code" = "good-code-123" ]; then touch "$D/ok"; exit 0; fi
    exit 2 ;;
  *) echo "2.1.0 (Claude Code)" ;;
esac
`,
    );
    await script(
      bin,
      "codex",
      `#!/bin/sh
case "$1 $2" in
  "login status") if [ -f "$CODEX_HOME/auth.json" ]; then echo "Logged in using ChatGPT"; else echo "Not logged in"; exit 1; fi ;;
  "login --device-auth")
    echo "Open https://auth.openai.com/codex/device and enter ABCD-12345"
    sleep 0.3
    echo '{}' > "$CODEX_HOME/auth.json"; exit 0 ;;
  *) echo "codex 0.50" ;;
esac
`,
    );
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    s = await startServer({ secrets: true });
    const b = await login(s.app);
    const create = async (kind: string, label: string) => (await s!.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind, label } })).json();
    const wait = async (id: string, until: (f: { state: string }) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const f = (await s!.app.inject({ url: `/api/accounts/${id}/login`, headers: { cookie: b.cookie } })).json().flow;
        if (f && until(f)) return f;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error("timeout");
    };

    const claude = await create("claude-cli", "Claude Max (work)");
    expect(claude).toMatchObject({ profile: "isolated", hasSecret: false, status: { state: "signed-out" } });
    expect((await s.app.inject({ method: "POST", url: `/api/accounts/${claude.id}/check`, headers: b.headers() })).json().status.state).toBe("signed-out");
    expect((await s.app.inject({ method: "POST", url: `/api/accounts/${claude.id}/login`, headers: b.headers() })).statusCode).toBe(200);
    const waiting = await wait(claude.id, (f) => f.state === "waiting" && (f as { acceptsCode?: boolean }).acceptsCode === true);
    expect(waiting.url).toBe("https://claude.ai/oauth/authorize?code=true&state=abc");
    expect(JSON.stringify(waiting)).not.toContain("evil.example");
    expect((await s.app.inject({ method: "POST", url: `/api/accounts/${claude.id}/login/code`, headers: b.headers(), payload: { code: "good-code-123" } })).statusCode).toBe(200);
    expect((await wait(claude.id, (f) => f.state !== "waiting")).state).toBe("succeeded");
    expect((await s.app.inject({ method: "POST", url: `/api/accounts/${claude.id}/check`, headers: b.headers() })).json().status).toMatchObject({ state: "ok", identity: "signed in (claude.ai)" });
    const env = await s.ctx.accounts.envFor("claude-code", claude.id);
    expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(s.root, "secrets", "profiles", claude.id));
    expect((await s.app.inject({ method: "POST", url: `/api/accounts/${claude.id}/logout`, headers: b.headers() })).json().status.state).toBe("signed-out");

    const codex = await create("codex-cli", "ChatGPT Pro");
    await s.app.inject({ method: "POST", url: `/api/accounts/${codex.id}/login`, headers: b.headers() });
    const dev = await wait(codex.id, (f) => f.state === "waiting");
    expect(dev).toMatchObject({ url: "https://auth.openai.com/codex/device", userCode: "ABCD-12345", acceptsCode: false });
    expect((await wait(codex.id, (f) => f.state !== "waiting")).state).toBe("succeeded");
    expect((await s.app.inject({ method: "POST", url: `/api/accounts/${codex.id}/check`, headers: b.headers() })).json().status).toMatchObject({ state: "ok", identity: "Logged in using ChatGPT" });

    // The machine's own sign-in is read, never changed.
    expect((await s.app.inject({ method: "POST", url: "/api/accounts/system-claude/logout", headers: b.headers() })).statusCode).toBe(409);
    // A code with no sign-in waiting is refused.
    expect((await s.app.inject({ method: "POST", url: `/api/accounts/${claude.id}/login/code`, headers: b.headers(), payload: { code: "late-code" } })).statusCode).toBe(409);
    // Removing an account deletes its profile.
    expect((await s.app.inject({ method: "DELETE", url: `/api/accounts/${claude.id}`, headers: b.headers() })).statusCode).toBe(204);
    await expect(readdir(path.join(s.root, "secrets", "profiles", claude.id))).rejects.toThrow();
  });

  it("parses only official sign-in URLs and device codes from CLI output", () => {
    expect(parseLoginOutput("\x1b[1mvisit https://chatgpt.com/auth?x=1\x1b[0m code: WXYZ-9876")).toEqual({ url: "https://chatgpt.com/auth?x=1", userCode: "WXYZ-9876", acceptsCode: false });
    expect(parseLoginOutput("https://user:pw@claude.ai/x https://claude.ai.evil.com/y")).toEqual({ acceptsCode: false });
    expect(parseLoginOutput("Error: request failed (https://auth.openai.com/api/accounts/deviceauth/usercode)").url).toBe("https://auth.openai.com/api/accounts/deviceauth/usercode");
    expect(loginFailureReason("visit https://claude.ai/oauth/x\nPaste code here if prompted > Couldn't log in: That code wasn't accepted. Sign in again to get a new code.\n")).toBe("That code wasn't accepted. Sign in again to get a new code.");
    expect(loginFailureReason("Opening browser…\n")).toBeUndefined();
  });
});

describe("MCP servers", () => {
  it("adds an http server with secret headers, tests it, and resolves it for a role", async () => {
    const seen: Array<{ method: string; auth: string | null; session: string | null }> = [];
    const mcpFetch = (async (_url: string, init: RequestInit) => {
      const h = new Headers(init.headers);
      const body = JSON.parse(String(init.body)) as { id?: number; method: string };
      seen.push({ method: body.method, auth: h.get("authorization"), session: h.get("mcp-session-id") });
      if (body.method === "initialize") return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", serverInfo: { name: "docs", version: "1.2" }, capabilities: {} } })}\n\n`, { status: 200, headers: { "content-type": "text/event-stream", "mcp-session-id": "sess-1" } });
      if (body.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "search" }, { name: "fetch" }] } }), { status: 200, headers: { "content-type": "application/json" } });
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;
    s = await startServer({ secrets: true, fetch: mcpFetch });
    const b = await login(s.app);
    const post = (payload: Record<string, unknown>) => s!.app.inject({ method: "POST", url: "/api/mcp-servers", headers: b.headers(), payload });
    expect((await post({ name: "docs", transport: "http", url: "http://example.com/mcp" })).statusCode).toBe(400);
    expect((await post({ name: "docs", transport: "http", url: "https://u:p@example.com/mcp" })).statusCode).toBe(400);
    const created = await post({ name: "docs", transport: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer mcp-secret-value" }, roles: ["orchestrator"] });
    expect(created.statusCode).toBe(201);
    const srv = created.json();
    expect(srv).toMatchObject({ headerNames: ["Authorization"], enabled: true, roles: ["orchestrator"] });
    expect(created.body).not.toContain("mcp-secret-value");
    expect((await post({ name: "docs", transport: "http", url: "https://mcp.example.com/other" })).statusCode).toBe(409);

    const tested = (await s.app.inject({ method: "POST", url: `/api/mcp-servers/${srv.id}/test`, headers: b.headers() })).json();
    expect(tested.status).toMatchObject({ state: "ok", serverName: "docs", serverVersion: "1.2", tools: ["search", "fetch"] });
    expect(seen.map((x) => x.method)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(seen.every((x) => x.auth === "Bearer mcp-secret-value")).toBe(true);
    expect(seen[2]!.session).toBe("sess-1");

    const list = await s.app.inject({ url: "/api/mcp-servers", headers: { cookie: b.cookie } });
    expect(list.body).not.toContain("mcp-secret-value");
    expect(await allFiles(s.root)).not.toContain("mcp-secret-value");
    expect(await s.ctx.mcpServers.configFor("orchestrator")).toEqual({ mcpServers: { docs: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer mcp-secret-value" } } } });
    expect(await s.ctx.mcpServers.configFor("advisor")).toEqual({ mcpServers: {} });

    await s.app.inject({ method: "PATCH", url: `/api/mcp-servers/${srv.id}`, headers: b.headers(), payload: { enabled: false } });
    expect(await s.ctx.mcpServers.configFor("orchestrator")).toEqual({ mcpServers: {} });
    expect((await s.app.inject({ method: "DELETE", url: `/api/mcp-servers/${srv.id}`, headers: b.headers() })).statusCode).toBe(204);
    expect((await s.app.inject({ url: "/api/mcp-servers", headers: { cookie: b.cookie } })).json().data.servers).toEqual([]);
  });

  it("runs only owner-allowlisted stdio commands and speaks MCP to them", async () => {
    const d = await tmp();
    const server = await script(
      d,
      "fake-mcp",
      `#!/usr/bin/env node
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { serverInfo: { name: "fs", version: process.env.FS_TOKEN ? "with-token" : "no-token" } } }));
  if (m.method === "tools/list") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "read_file" }] } }));
});
`,
    );
    s = await startServer({ secrets: true, runtimesFile: { providers: {}, mcpCommands: [server] } });
    const b = await login(s.app);
    const post = (payload: Record<string, unknown>) => s!.app.inject({ method: "POST", url: "/api/mcp-servers", headers: b.headers(), payload });
    expect((await post({ name: "sh", transport: "stdio", command: "/bin/sh", args: ["-c", "id"] })).statusCode).toBe(400);
    const srv = (await post({ name: "fs", transport: "stdio", command: server, env: { FS_TOKEN: "fs-secret" }, roles: ["worker"] })).json();
    expect(srv).toMatchObject({ envNames: ["FS_TOKEN"], transport: "stdio" });
    const tested = (await s.app.inject({ method: "POST", url: `/api/mcp-servers/${srv.id}/test`, headers: b.headers() })).json();
    expect(tested.status).toMatchObject({ state: "ok", serverName: "fs", serverVersion: "with-token", tools: ["read_file"] });
    expect((await s.app.inject({ url: "/api/mcp-servers", headers: { cookie: b.cookie } })).json().data.allowedCommands).toEqual([server]);
  });
});
