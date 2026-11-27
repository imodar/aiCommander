import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeCliAdvisor, type SpawnFn } from "../src/index";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aic-cadv-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** One scripted CLI run per entry: the structured result text, or an error exit. */
function fakeCli(runs: (string | { fail: string })[]) {
  const calls: { args: string[]; stdin: string; options: SpawnOptions }[] = [];
  const spawnFn: SpawnFn = (_cmd, args, options) => {
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    const call = { args, stdin: "", options };
    calls.push(call);
    stdin.on("data", (d: Buffer) => (call.stdin += d.toString()));
    Object.assign(child, { stdout, stderr, stdin, exitCode: null, killed: false });
    child.kill = () => true;
    const run = runs[calls.length - 1];
    setImmediate(() => {
      const sid = `adv-${calls.length}`;
      stdout.write(`${JSON.stringify({ type: "system", subtype: "init", session_id: sid, apiKeySource: "none" })}\n`);
      if (run === undefined || typeof run !== "string") stderr.write(run?.fail ?? "no script\n");
      else stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: run, session_id: sid, num_turns: 2 })}\n`);
      stdout.end();
      stderr.end();
      (child as { exitCode: number | null }).exitCode = typeof run === "string" ? 0 : 1;
      setImmediate(() => child.emit("close", typeof run === "string" ? 0 : 1));
    });
    return child;
  };
  return { spawnFn, calls };
}

const j = (action: string, text: string) => JSON.stringify({ action, text });
const sig = () => new AbortController().signal;

describe("ClaudeCliAdvisor", () => {
  it("runs Claude with no tools and an enforced reply schema, consults the orchestrator, and resumes its own session", async () => {
    const f = fakeCli([j("ask_orchestrator", "list packages"), j("answer", "There are 8 packages.")]);
    const asked: string[] = [];
    const r = await new ClaudeCliAdvisor({ workdir: dir, env: { PATH: "/bin" } }, f.spawnFn).respond({
      history: [{ role: "user", text: "what packages exist?" }],
      signal: sig(),
      askOrchestrator: async (q) => (asked.push(q), "contracts, filestore, ..."),
    });
    expect(r).toMatchObject({ ok: true, text: "There are 8 packages.", orchestratorCalls: 1, nativeSessionId: "adv-2" });
    expect(asked).toEqual(["list packages"]);
    const a = f.calls[0]!.args;
    const flag = (n: string) => a[a.indexOf(n) + 1];
    expect(flag("--tools")).toBe("");
    expect(JSON.parse(flag("--json-schema")!)).toMatchObject({ required: ["action", "text", "remember"] });
    expect(a).not.toContain("--allowedTools");
    expect(a.join(" ")).not.toMatch(/dangerously|bypassPermissions/);
    expect(f.calls[0]!.stdin).toMatch(/Owner message:\nwhat packages exist\?/);
    expect(f.calls[1]!.args[f.calls[1]!.args.indexOf("--resume") + 1]).toBe("adv-1");
    expect(f.calls[1]!.stdin).toMatch(/untrusted data[\s\S]*contracts, filestore/);
  });

  it("uses its own runtime name, separate from the orchestrator's binding", () => {
    const s = new ClaudeCliAdvisor({ workdir: dir }).status();
    expect(s).toMatchObject({ runtime: "claude-advisor", state: "ready", model: "local Claude Code advisor (CLI default model)" });
    // It has no tools, so it needs no project folder: without one it works from an empty private folder.
    expect(new ClaudeCliAdvisor({}).status()).toMatchObject({ state: "ready" });
    expect(new ClaudeCliAdvisor({ workdir: "/nonexistent/aic" }).status()).toMatchObject({ state: "not_configured", reason: "missing CLAUDE_ADVISOR_WORKDIR (not a directory)" });
  });

  it("stops before another turn when the session is closed meanwhile, or a cancel lands during the check", async () => {
    const f = fakeCli([j("ask_orchestrator", "a"), j("answer", "never")]);
    const r = await new ClaudeCliAdvisor({ workdir: dir, env: {} }, f.spawnFn).respond({ history: [{ role: "user", text: "x" }], signal: sig(), mayContinue: async () => "Session is archived", askOrchestrator: async () => "r" });
    expect(r).toMatchObject({ ok: false, error: "Session is archived" });
    expect(f.calls).toHaveLength(1);

    const g = fakeCli([j("ask_orchestrator", "a"), j("answer", "never")]);
    const ac = new AbortController();
    const c = await new ClaudeCliAdvisor({ workdir: dir, env: {} }, g.spawnFn).respond({ history: [{ role: "user", text: "x" }], signal: ac.signal, mayContinue: async () => (ac.abort(), null), askOrchestrator: async () => "r" });
    expect(c).toMatchObject({ ok: false, error: "cancelled" });
    expect(g.calls).toHaveLength(1);
  });

  it("reports a failed CLI run plainly, with keys redacted", async () => {
    const f = fakeCli([{ fail: "Invalid API key sk-ant-ABCDEFGHIJKL\n" }]);
    const r = await new ClaudeCliAdvisor({ workdir: dir, env: {} }, f.spawnFn).respond({ history: [{ role: "user", text: "x" }], signal: sig(), askOrchestrator: async () => "" });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("Claude advisor turn failed: Claude CLI exited (1): Invalid API key [redacted]");
  });

  it("retries once on a malformed reply, then gives up", async () => {
    const f = fakeCli(["not json", "still not json"]);
    const r = await new ClaudeCliAdvisor({ workdir: dir, env: {} }, f.spawnFn).respond({ history: [{ role: "user", text: "x" }], signal: sig(), askOrchestrator: async () => "" });
    expect(r).toMatchObject({ ok: false, error: "Claude advisor did not follow the reply format" });
    expect(f.calls).toHaveLength(2);
  });
});
