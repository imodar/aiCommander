import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Response } from "openai/resources/responses/responses";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeOrchestrator, OpenAIAdvisor, READ_ONLY_TOOLS, type QueryFn, type ResponsesClient } from "../src/index";

// ---- OpenAI advisor --------------------------------------------------------

function fakeResponse(output: unknown[], output_text = "", status: Response["status"] = "completed"): Response {
  return { id: "resp_x", status, output, output_text } as unknown as Response;
}

function scriptedClient(responses: Response[]) {
  const calls: Parameters<ResponsesClient["responses"]["create"]>[0][] = [];
  const client: ResponsesClient = {
    responses: {
      create: async (params) => {
        calls.push(structuredClone(params));
        const r = responses.shift();
        if (!r) throw new Error("no more scripted responses");
        return r;
      },
    },
  };
  return { client, calls };
}

const fnCall = (id: string, args: unknown, name = "ask_orchestrator") => ({ type: "function_call", call_id: id, name, arguments: JSON.stringify(args) });
const signal = () => new AbortController().signal;

describe("OpenAIAdvisor", () => {
  it("reports not_configured without key and model, and never calls out", async () => {
    const a = OpenAIAdvisor.fromEnv({});
    expect(a.status()).toMatchObject({ state: "not_configured", reason: "missing OPENAI_API_KEY, OPENAI_ADVISOR_MODEL" });
    const r = await a.respond({ history: [{ role: "user", text: "hi" }], signal: signal(), askOrchestrator: async () => "x" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not configured/);
  });

  it("routes a function call to the orchestrator and returns the final answer", async () => {
    const { client, calls } = scriptedClient([
      fakeResponse([fnCall("call_1", { request: "list the packages" })]),
      fakeResponse([{ type: "message", role: "assistant", content: [] }], "There are three packages."),
    ]);
    const asked: string[] = [];
    const a = new OpenAIAdvisor({ model: "test-model" }, client);
    expect(a.status()).toMatchObject({ state: "ready", model: "test-model" });
    const r = await a.respond({ history: [{ role: "user", text: "what is in the repo?" }], signal: signal(), askOrchestrator: async (q) => (asked.push(q), "contracts, filestore, relay") });

    expect(r).toEqual({ ok: true, text: "There are three packages.", orchestratorCalls: 1 });
    expect(asked).toEqual(["list the packages"]);
    expect(calls[0]).toMatchObject({ model: "test-model", store: false, parallel_tool_calls: false, input: [{ role: "user", content: "what is in the repo?" }] });
    expect(calls[1]!.input).toContainEqual({ type: "function_call_output", call_id: "call_1", output: "contracts, filestore, relay" });
  });

  it("enforces the orchestrator call budget and the round limit", async () => {
    const many = Array.from({ length: 4 }, (_, i) => fakeResponse([fnCall(`c${i}`, { request: `q${i}` })]));
    const { client, calls } = scriptedClient(many);
    let asked = 0;
    const a = new OpenAIAdvisor({ model: "m", maxOrchestratorCalls: 2, maxRounds: 4 }, client);
    const r = await a.respond({ history: [], signal: signal(), askOrchestrator: async () => (asked++, "ok") });
    expect(asked).toBe(2);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/stopped after 4 rounds/);
    expect(JSON.stringify(calls[3]!.input)).toContain("budget exhausted");
  });

  it("rejects unknown tools and bad arguments without calling the orchestrator", async () => {
    const { client } = scriptedClient([
      fakeResponse([fnCall("a", { request: "x" }, "shell"), fnCall("b", { nope: 1 })]),
      fakeResponse([], "done"),
    ]);
    let asked = 0;
    const r = await new OpenAIAdvisor({ model: "m" }, client).respond({ history: [], signal: signal(), askOrchestrator: async () => (asked++, "") });
    expect(asked).toBe(0);
    expect(r).toMatchObject({ ok: true, text: "done", orchestratorCalls: 0 });
  });

  it("reports upstream failures and incomplete responses as failures", async () => {
    const failing: ResponsesClient = { responses: { create: async () => { throw new Error("boom"); } } };
    expect(await new OpenAIAdvisor({ model: "m" }, failing).respond({ history: [], signal: signal(), askOrchestrator: async () => "" })).toMatchObject({ ok: false, error: "OpenAI request failed: boom" });
    const { client } = scriptedClient([fakeResponse([], "partial", "incomplete")]);
    expect(await new OpenAIAdvisor({ model: "m" }, client).respond({ history: [], signal: signal(), askOrchestrator: async () => "" })).toMatchObject({ ok: false, error: "OpenAI response incomplete" });
  });
});

// ---- Claude orchestrator ---------------------------------------------------

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aic-relay-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const init = (apiKeySource = "ANTHROPIC_API_KEY") => ({ type: "system", subtype: "init", session_id: "native-1", apiKeySource }) as unknown as SDKMessage;
const assistant = (content: unknown[]) => ({ type: "assistant", parent_tool_use_id: null, session_id: "native-1", message: { content } }) as unknown as SDKMessage;
const success = (result: string) => ({ type: "result", subtype: "success", is_error: false, result, session_id: "native-1", num_turns: 2, total_cost_usd: 0.01 }) as unknown as SDKMessage;

function fakeQuery(messages: SDKMessage[]) {
  const seen: { prompt: string; options?: Options }[] = [];
  const fn: QueryFn = (params) => {
    seen.push(params);
    return (async function* () {
      for (const m of messages) yield m;
    })();
  };
  return { fn, seen };
}

function orchestrator(fn: QueryFn, extra: Record<string, unknown> = {}) {
  return new ClaudeOrchestrator({ apiKey: "sk-ant-test", workdir: dir, configDir: path.join(dir, ".claude-orch"), ...extra }, fn);
}

describe("ClaudeOrchestrator", () => {
  it("reports not_configured without key, workdir and config dir", async () => {
    const o = ClaudeOrchestrator.fromEnv({});
    expect(o.status()).toMatchObject({ state: "not_configured", reason: "missing ANTHROPIC_API_KEY, CLAUDE_ORCHESTRATOR_WORKDIR, CLAUDE_ORCHESTRATOR_CONFIG_DIR" });
    expect((await o.run({ prompt: "x", signal: signal() })).ok).toBe(false);
  });

  it("runs read-only, isolated from operator settings, with a replaced environment", async () => {
    const { fn, seen } = fakeQuery([init(), success("ok")]);
    process.env.SOME_OTHER_SECRET = "must-not-leak";
    try {
      await orchestrator(fn).run({ prompt: "hello", resumeNativeSessionId: "native-0", signal: signal() });
    } finally {
      delete process.env.SOME_OTHER_SECRET;
    }
    const o = seen[0]!.options!;
    expect(o.tools).toEqual([...READ_ONLY_TOOLS]);
    // No blanket allow rule: reads stay inside cwd.
    expect(o.allowedTools).toBeUndefined();
    expect(o.permissionMode).toBe("dontAsk");
    expect(o.settingSources).toEqual([]);
    expect(o.mcpServers).toEqual({});
    expect(o.resume).toBe("native-0");
    expect(o.cwd).toBe(dir);
    expect(Object.keys(o.env!).sort()).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_AGENT_SDK_CLIENT_APP", "CLAUDE_CONFIG_DIR", "HOME", "PATH"]);
    expect(o.canUseTool).toBeUndefined();
    expect(o.env!.ANTHROPIC_API_KEY).toBe("sk-ant-test");
    expect(Object.values(o.env!)).not.toContain("must-not-leak");
  });

  it("returns the result, native session id and tool uses", async () => {
    const events: string[] = [];
    const { fn } = fakeQuery([init(), assistant([{ type: "tool_use", name: "Glob" }]), assistant([{ type: "text", text: "Found 3." }]), success("Found 3 packages.")]);
    const r = await orchestrator(fn).run({ prompt: "x", signal: signal() }, (e) => events.push(e.type));
    expect(r).toMatchObject({ ok: true, text: "Found 3 packages.", nativeSessionId: "native-1", toolUses: ["Glob"], numTurns: 2 });
    expect(events).toEqual(["session", "tool_use", "text"]);
  });

  it("refuses to run on any credential other than an Anthropic API key", async () => {
    const { fn } = fakeQuery([init("none"), success("should not be used")]);
    const r = await orchestrator(fn).run({ prompt: "x", signal: signal() });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/credential source is "none"/);
  });

  it("reports error results and cancellation as failures", async () => {
    const err = { type: "result", subtype: "error_max_turns", is_error: true, errors: ["too many"], session_id: "native-1", num_turns: 12, total_cost_usd: 0.5 } as unknown as SDKMessage;
    expect(await orchestrator(fakeQuery([init(), err]).fn).run({ prompt: "x", signal: signal() })).toMatchObject({ ok: false, error: "Claude run failed: error_max_turns: too many" });

    const ac = new AbortController();
    const hanging: QueryFn = (params) =>
      (async function* () {
        yield init();
        await new Promise((_, reject) => params.options!.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))));
      })();
    const p = orchestrator(hanging).run({ prompt: "x", signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    expect(await p).toMatchObject({ ok: false, error: "cancelled" });

    // An already-cancelled request never starts the SDK.
    const pre = new AbortController();
    pre.abort();
    const f = fakeQuery([init(), success("should not run")]);
    expect(await orchestrator(f.fn).run({ prompt: "x", signal: pre.signal })).toMatchObject({ ok: false, error: "cancelled" });
    expect(f.seen).toHaveLength(0);
  });

  it("clips oversized output", async () => {
    const { fn } = fakeQuery([init(), success("x".repeat(100))]);
    const r = await orchestrator(fn, { maxResultChars: 10 }).run({ prompt: "x", signal: signal() });
    expect(r.text).toBe(`${"x".repeat(10)}\n[truncated by Commander]`);
  });
});
