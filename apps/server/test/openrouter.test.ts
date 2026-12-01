import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { advisorFor, orchestratorFor } from "@aicommander/relay";
import { describeOpenRouterKey } from "../src/runtimes/registry";
import type { MemberRunner } from "../src/team/service";
import { createProject, login, startServer, type TestServer } from "./helpers";

/*
 * OpenRouter as a provider: an OpenRouter key on the Accounts page lets Claude Code
 * run against OpenRouter's Anthropic-compatible endpoint (no relay of Commander's own).
 */

let s: TestServer | null = null;
const dirs: string[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const GOOD = "sk-or-v1-goodKeyValue1234567890";
const caps = { sendMessage: "supported", streamEvents: "supported", resume: "supported", cancel: "supported" } as const;

/** Fake OpenRouter: /api/v1/key needs the good key, /api/v1/models is public. */
function fakeOpenRouter(seen: string[] = []) {
  return (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const auth = new Headers(init.headers).get("authorization") ?? "";
    seen.push(`${u.hostname}${u.pathname} ${auth ? "auth" : "anon"}`);
    if (u.hostname !== "openrouter.ai") return new Response("{}", { status: 404 });
    if (u.pathname === "/api/v1/key") {
      if (auth !== `Bearer ${GOOD}`) return new Response("{}", { status: 401 });
      return Response.json({ data: { label: "sk-or-v1-goo...890", usage: 1.2, limit: 20, is_free_tier: false } });
    }
    if (u.pathname === "/api/v1/models")
      return Response.json({
        data: [
          { id: "some/other-model", name: "Other" },
          { id: "openai/gpt-5", name: "GPT-5", pricing: { prompt: "0.00000125", completion: "0.00001" }, supported_parameters: ["tools", "temperature"] },
          { id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
          { id: "qwen/qwen3-coder:free", name: "Qwen3 Coder (free)", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"] },
          { id: "z-ai/glm-4.5-air:free", name: "GLM 4.5 Air", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"] },
          { id: "some/chat-only:free", name: "Chat only", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["temperature"] },
          { id: "bad id with spaces" },
        ],
      });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
}

async function fakeClaude(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), "aic-or-"));
  dirs.push(d);
  const p = path.join(d, "claude");
  await writeFile(p, "#!/bin/sh\necho '2.1.0 (Claude Code)'\n");
  await chmod(p, 0o755);
  return p;
}

describe("OpenRouter provider", () => {
  it("verifies the key with OpenRouter, backs Claude Code, flags separate billing, and never returns the key", async () => {
    const seen: string[] = [];
    s = await startServer({ secrets: true, fetch: fakeOpenRouter(seen), runtimesFile: { providers: { openrouter: { command: await fakeClaude() } }, mcpCommands: [] } });
    const b = await login(s.app);

    // Before a key exists, the runtime is not configured.
    let reg = (await s.app.inject({ url: "/api/runtimes", headers: { cookie: b.cookie } })).json().data;
    expect(reg.providers.find((p: { id: string }) => p.id === "openrouter")).toMatchObject({ configured: false, auth: "api-key-ref", billedSeparately: true, vendor: "openrouter" });

    const bad = await s.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "openrouter-api-key", label: "OR", secret: "sk-or-v1-wrongKeyValue000000" } });
    expect(bad.statusCode).toBe(400);
    const acc = (await s.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "openrouter-api-key", label: "OR", secret: GOOD } })).json();
    expect(acc.status).toMatchObject({ state: "ok", detail: expect.stringContaining("$1.20 used of $20.00 limit") });
    expect(seen).toContain("openrouter.ai/api/v1/key auth");

    reg = (await s.app.inject({ url: "/api/runtimes", headers: { cookie: b.cookie } })).json().data;
    const or = reg.providers.find((p: { id: string }) => p.id === "openrouter");
    expect(or).toMatchObject({ configured: true, kind: "cli", roles: ["advisor", "orchestrator", "worker"], accounts: [{ id: acc.id, label: "OR", state: "ok" }] });

    // The test asks OpenRouter too, and offers its real model ids (known families first).
    const t = await s.app.inject({ method: "POST", url: "/api/runtimes/openrouter/test", headers: b.headers() });
    expect(t.json()).toMatchObject({ state: "ok", detail: expect.stringMatching(/^Claude Code starts; key works/) });
    reg = (await s.app.inject({ url: "/api/runtimes", headers: { cookie: b.cookie } })).json().data;
    const models: { id: string; label: string }[] = reg.providers.find((p: { id: string }) => p.id === "openrouter").models;
    const ids = models.map((m) => m.id);
    expect(ids.slice(0, 4)).toEqual(["default", "sonnet", "opus", "haiku"]);
    // Free models come right after, marked; a model that cannot take tools (Claude Code needs them) is left out.
    expect(ids.slice(4, 6)).toEqual(["z-ai/glm-4.5-air:free", "qwen/qwen3-coder:free"]);
    expect(models.find((m) => m.id === "z-ai/glm-4.5-air:free")?.label).toBe("GLM 4.5 Air (free)");
    expect(models.find((m) => m.id === "qwen/qwen3-coder:free")?.label).toBe("Qwen3 Coder (free)");
    expect(ids).not.toContain("some/chat-only:free");
    expect(ids.indexOf("anthropic/claude-sonnet-4.5")).toBeLessThan(ids.indexOf("openai/gpt-5"));
    expect(ids.indexOf("openai/gpt-5")).toBeLessThan(ids.indexOf("some/other-model"));
    expect(ids).not.toContain("bad id with spaces");
    expect(JSON.stringify(reg)).not.toContain(GOOD);

    // Choosing OpenRouter without naming a key uses the OpenRouter key, never the machine's Claude sign-in.
    const put = await s.app.inject({ method: "PUT", url: "/api/runtimes/assignments/orchestrator", headers: b.headers(), payload: { providerId: "openrouter", model: "openai/gpt-5" } });
    expect(put.json()).toMatchObject({ providerId: "openrouter", model: "openai/gpt-5", accountId: acc.id });
    expect(await s.ctx.runtimes.envFor("orchestrator")).toEqual({ ANTHROPIC_AUTH_TOKEN: GOOD, ANTHROPIC_BASE_URL: "https://openrouter.ai/api" });
  });

  it("runs a team member through Claude Code with its OpenRouter key and model slug", async () => {
    const runs: { env: Record<string, string>; model: string | null }[] = [];
    const runner: MemberRunner = ({ member, env }) => ({
      runtime: "claude-code",
      status: () => ({ runtime: "claude-code", state: "ready", capabilities: caps }),
      run: async () => (runs.push({ env, model: member.model }), { ok: true, text: "done via openrouter", nativeSessionId: null, toolUses: [] }),
    });
    s = await startServer({ secrets: true, memberRunner: runner, fetch: fakeOpenRouter() });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const acc = (await s.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "openrouter-api-key", label: "OR", secret: GOOD } })).json();
    const res = await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/members`, headers: b.headers(), payload: { members: [{ name: "or-coder", accountId: acc.id, model: "openai/gpt-5", role: "coding" }] } });
    expect(res.statusCode).toBe(200);
    await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/tasks`, headers: b.headers(), payload: { title: "Port module", assignee: "or-coder" } });
    for (let i = 0; i < 100 && runs.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(runs[0]).toEqual({ env: { ANTHROPIC_AUTH_TOKEN: GOOD, ANTHROPIC_BASE_URL: "https://openrouter.ai/api" }, model: "openai/gpt-5" });
  });

  it("the relay builds Claude Code for OpenRouter only with a key, and adds nothing else", () => {
    const a = { providerId: "openrouter", model: "openai/gpt-5", accountId: "acc_0123456789abcdef" };
    const none = { env: {}, mcpServers: {} };
    expect(orchestratorFor(a, {}, none)).toMatch(/needs an OpenRouter key/);
    expect(advisorFor(a, {}, none)).toMatch(/needs an OpenRouter key/);
    const extras = { env: { ANTHROPIC_AUTH_TOKEN: GOOD, ANTHROPIC_BASE_URL: "https://openrouter.ai/api", CLAUDE_CONFIG_DIR: "/x" }, mcpServers: {} };
    const o = orchestratorFor(a, { PATH: "/bin" }, extras);
    expect(typeof o).not.toBe("string");
    const cfg = (o as unknown as { cfg: { env: Record<string, string>; model: string } }).cfg;
    expect(cfg.model).toBe("openai/gpt-5");
    expect(cfg.env).toEqual({ PATH: "/bin", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ANTHROPIC_AUTH_TOKEN: GOOD, ANTHROPIC_BASE_URL: "https://openrouter.ai/api" });
    expect(typeof advisorFor(a, {}, extras)).not.toBe("string");
  });

  it("describes the key answer without key material", () => {
    expect(describeOpenRouterKey({ data: { usage: 0, limit: null, is_free_tier: true } })).toBe("key works (billed on your OpenRouter credits), $0.00 used, free tier");
    expect(describeOpenRouterKey(null)).toBeUndefined();
  });
});
