import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeCliOrchestrator, claudeCliEnv, type SpawnFn } from "../src/index";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aic-cli-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const init = (apiKeySource = "none") => ({ type: "system", subtype: "init", session_id: "cli-sess-1", apiKeySource });
const assistant = (content: unknown[]) => ({ type: "assistant", parent_tool_use_id: null, message: { content } });
const result = (text: string) => ({ type: "result", subtype: "success", is_error: false, result: text, session_id: "cli-sess-1", num_turns: 2, total_cost_usd: 0 });

/** Fake `claude` process: writes the scripted stdout lines, then exits. */
function fakeSpawn(lines: (object | string)[], opts: { code?: number; stderr?: string; hang?: boolean } = {}) {
  const calls: { cmd: string; args: string[]; options: SpawnOptions; stdin: string }[] = [];
  let killed = false;
  const spawnFn: SpawnFn = (cmd, args, options) => {
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    const call = { cmd, args, options, stdin: "" };
    calls.push(call);
    stdin.on("data", (d: Buffer) => (call.stdin += d.toString()));
    Object.assign(child, { stdout, stderr, stdin, exitCode: null, killed: false });
    const finish = (code: number | null) => {
      stdout.end();
      stderr.end();
      (child as { exitCode: number | null }).exitCode = code;
      setImmediate(() => child.emit("close", code));
    };
    child.kill = () => {
      killed = true;
      (child as { killed: boolean }).killed = true;
      finish(null);
      return true;
    };
    setImmediate(() => {
      for (const l of lines) stdout.write(`${typeof l === "string" ? l : JSON.stringify(l)}\n`);
      if (opts.stderr) stderr.write(opts.stderr);
      if (!opts.hang) finish(opts.code ?? 0);
    });
    return child;
  };
  return { spawnFn, calls, wasKilled: () => killed };
}

const sig = () => new AbortController().signal;

describe("ClaudeCliOrchestrator", () => {
  it("is not configured without a working directory", () => {
    expect(ClaudeCliOrchestrator.fromEnv({}).status()).toMatchObject({ state: "not_configured", reason: "missing CLAUDE_ORCHESTRATOR_WORKDIR" });
  });

  it("says plainly that it is a local Claude Code session", () => {
    expect(new ClaudeCliOrchestrator({ workdir: dir }).status()).toMatchObject({ state: "ready", model: "local Claude Code session (CLI default model)" });
  });

  it("runs the CLI read-only with the prompt on stdin and parses the stream", async () => {
    const f = fakeSpawn([init(), "not json", assistant([{ type: "tool_use", name: "Glob" }]), assistant([{ type: "text", text: "partial" }]), result("src, test")]);
    const o = new ClaudeCliOrchestrator({ workdir: dir, env: { PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "sk-ant-should-not-pass" } }, f.spawnFn);
    const events: string[] = [];
    const r = await o.run({ prompt: "list dirs", signal: sig() }, (e) => events.push(e.type));

    expect(r).toMatchObject({ ok: true, text: "src, test", nativeSessionId: "cli-sess-1", toolUses: ["Glob"], numTurns: 2 });
    expect(events).toEqual(["session", "tool_use", "text"]);
    expect(o.lastCredentialSource).toBe("none");

    const c = f.calls[0]!;
    expect(c.stdin).toBe("list dirs");
    expect(c.args).not.toContain("list dirs");
    expect(c.options).toMatchObject({ cwd: dir, shell: false });
    expect(c.options.env).toEqual({ PATH: "/bin", HOME: "/h" });
    const flag = (name: string) => c.args[c.args.indexOf(name) + 1];
    expect(c.args[0]).toBe("-p");
    expect(flag("--output-format")).toBe("stream-json");
    expect(flag("--tools")).toBe("Read,Glob,Grep");
    // No blanket allow rule: that would let the tools read outside the working directory.
    expect(c.args).not.toContain("--allowedTools");
    expect(flag("--max-turns")).toBe("12");
    expect(flag("--max-budget-usd")).toBe("2");
    expect(flag("--permission-mode")).toBe("dontAsk");
    expect(flag("--setting-sources")).toBe("");
    expect(c.args).toContain("--strict-mcp-config");
    expect(c.args).not.toContain("--resume");
    expect(c.args.join(" ")).not.toMatch(/dangerously|bypassPermissions/);
  });

  it("resumes the bound native session", async () => {
    const f = fakeSpawn([init(), result("ok")]);
    await new ClaudeCliOrchestrator({ workdir: dir, env: {} }, f.spawnFn).run({ prompt: "x", resumeNativeSessionId: "cli-sess-0", signal: sig() });
    const a = f.calls[0]!.args;
    expect(a[a.indexOf("--resume") + 1]).toBe("cli-sess-0");
  });

  it("refuses to run on a separately billed API key", async () => {
    const f = fakeSpawn([init("ANTHROPIC_API_KEY"), result("should not count")], { hang: true });
    const r = await new ClaudeCliOrchestrator({ workdir: dir, env: {} }, f.spawnFn).run({ prompt: "x", signal: sig() });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/refused: .*ANTHROPIC_API_KEY/);
    expect(f.wasKilled()).toBe(true);
  });

  it("reports a CLI that exits without a result, with keys redacted", async () => {
    const f = fakeSpawn([], { code: 1, stderr: "Invalid API key sk-ant-ABCDEFGHIJKLMNOP · Please run /login\n" });
    const r = await new ClaudeCliOrchestrator({ workdir: dir, env: {} }, f.spawnFn).run({ prompt: "x", signal: sig() });
    expect(r).toMatchObject({ ok: false, error: "Claude CLI exited (1): Invalid API key [redacted] · Please run /login" });
  });

  it("kills the CLI when the request is cancelled", async () => {
    const f = fakeSpawn([init()], { hang: true });
    const ac = new AbortController();
    const p = new ClaudeCliOrchestrator({ workdir: dir, env: {} }, f.spawnFn).run({ prompt: "x", signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    const r = await p;
    expect(r).toMatchObject({ ok: false, error: "cancelled", nativeSessionId: "cli-sess-1" });
    expect(f.wasKilled()).toBe(true);
  });

  it("treats a result after the time limit as a failure and escalates to SIGKILL", async () => {
    const signals: string[] = [];
    const f = fakeSpawn([init()], { hang: true });
    const spawnFn: SpawnFn = (c, a, o) => {
      const child = f.spawnFn(c, a, o);
      const orig = child.kill.bind(child);
      // Ignore SIGTERM like a stuck CLI; only SIGKILL ends it.
      child.kill = ((sig?: NodeJS.Signals) => (signals.push(String(sig)), sig === "SIGKILL" ? orig() : true)) as typeof child.kill;
      return child;
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const p = new ClaudeCliOrchestrator({ workdir: dir, env: {}, timeoutMs: 1000 }, spawnFn).run({ prompt: "x", signal: sig() });
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.advanceTimersByTimeAsync(10_000);
      const r = await p;
      expect(r.ok).toBe(false);
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not hang when stdout stays open after SIGKILL (a grandchild holds the pipe, issue 8)", async () => {
    const signals: string[] = [];
    const spawnFn: SpawnFn = () => {
      const child = new EventEmitter() as ChildProcess & EventEmitter;
      const stdout = new PassThrough();
      Object.assign(child, { stdout, stderr: new PassThrough(), stdin: new PassThrough(), exitCode: null, killed: false });
      setImmediate(() => stdout.write(`${JSON.stringify(init())}\n`));
      // The process "dies" on SIGKILL, but stdout is never ended by anyone.
      child.kill = ((sig?: NodeJS.Signals) => {
        signals.push(String(sig));
        if (sig === "SIGKILL") {
          (child as { exitCode: number | null }).exitCode = 137;
          child.emit("exit", null, "SIGKILL");
        }
        return true;
      }) as typeof child.kill;
      return child;
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let done = false;
      const p = new ClaudeCliOrchestrator({ workdir: dir, env: {}, timeoutMs: 1000 }, spawnFn).run({ prompt: "x", signal: sig() }).finally(() => (done = true));
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(done).toBe(true);
      const r = await p;
      expect(r).toMatchObject({ ok: false, error: "timed out" });
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a run whose output exceeds the cap", async () => {
    const big = "x".repeat(1024 * 1024);
    const f = fakeSpawn([init(), ...Array.from({ length: 33 }, () => big)], { hang: true });
    const r = await new ClaudeCliOrchestrator({ workdir: dir, env: {} }, f.spawnFn).run({ prompt: "x", signal: sig() });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/exceeded/);
    expect(f.wasKilled()).toBe(true);
  });

  it("does not start the CLI for an already-cancelled request", async () => {
    const f = fakeSpawn([init(), result("should not run")]);
    const ac = new AbortController();
    ac.abort();
    const r = await new ClaudeCliOrchestrator({ workdir: dir, env: {} }, f.spawnFn).run({ prompt: "x", signal: ac.signal });
    expect(r).toMatchObject({ ok: false, error: "cancelled" });
    expect(f.calls).toHaveLength(0);
  });

  it("never passes API keys through the default environment", () => {
    expect(claudeCliEnv({ PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", GITHUB_TOKEN: "t", CLAUDE_CODE_OAUTH_TOKEN: "t" })).toEqual({ PATH: "/bin", HOME: "/h", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
  });

  it("loads only the MCP servers enabled for it, from a private file that is removed after the run", async () => {
    let seen: { file: string; mode: number; body: string } | undefined;
    const f = fakeSpawn([init(), result("ok")]);
    const spawnFn: SpawnFn = (cmd, args, options) => {
      const file = args[args.indexOf("--mcp-config") + 1]!;
      const { statSync, readFileSync } = require("node:fs") as typeof import("node:fs");
      seen = { file, mode: statSync(file).mode & 0o777, body: readFileSync(file, "utf8") };
      return f.spawnFn(cmd, args, options);
    };
    const o = new ClaudeCliOrchestrator({ workdir: dir, env: {}, mcpServers: { docs: { type: "http", url: "https://mcp.example", headers: { Authorization: "Bearer s3cret" } }, "bad name!": { command: "x" } } }, spawnFn);
    expect((await o.run({ prompt: "x", signal: sig() })).ok).toBe(true);
    const args = f.calls[0]!.args;
    expect(args).toContain("--strict-mcp-config");
    expect(args.slice(args.indexOf("--allowedTools"), args.indexOf("--allowedTools") + 2)).toEqual(["--allowedTools", "mcp__docs"]);
    // The secret never appears on the command line, only in the 0600 file.
    expect(args.join(" ")).not.toContain("s3cret");
    expect(seen!.mode).toBe(0o600);
    expect(JSON.parse(seen!.body)).toEqual({ mcpServers: { docs: { type: "http", url: "https://mcp.example", headers: { Authorization: "Bearer s3cret" } } } });
    const { existsSync } = await import("node:fs");
    expect(existsSync(seen!.file)).toBe(false);
  });

  it("passes no MCP config when none is enabled", () => {
    const args = new ClaudeCliOrchestrator({ workdir: dir, env: {} }).buildArgs({});
    expect(args).not.toContain("--mcp-config");
    expect(args).not.toContain("--allowedTools");
  });

  it("offers project agents as read-only subagents through Task, from a private file", async () => {
    let body = "";
    const f = fakeSpawn([init(), result("ok")]);
    const spawnFn: SpawnFn = (cmd, args, options) => {
      const { readFileSync } = require("node:fs") as typeof import("node:fs");
      body = readFileSync(args[args.indexOf("--agents") + 1]!, "utf8");
      return f.spawnFn(cmd, args, options);
    };
    const o = new ClaudeCliOrchestrator({ workdir: dir, env: {} }, spawnFn);
    await o.run({ prompt: "x", signal: sig(), agents: { reviewer: { description: "Reviews", prompt: "You review.", tools: ["Read", "Bash", "Edit"], model: "sonnet" }, "Bad Name": { description: "x", prompt: "x" } } });
    const args = f.calls[0]!.args;
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Task");
    expect(args.slice(args.indexOf("--allowedTools"), args.indexOf("--allowedTools") + 2)).toEqual(["--allowedTools", "Task"]);
    // Write tools from the file are dropped: subagents stay read-only.
    expect(JSON.parse(body)).toEqual({ reviewer: { description: "Reviews", prompt: "You review.", tools: ["Read"], model: "sonnet" } });
  });

  it("never offers subagents to a tool-less session (the advisor)", () => {
    const args = new ClaudeCliOrchestrator({ workdir: dir, env: {}, tools: [] }).buildArgs({}, undefined, "/tmp/agents.json");
    expect(args).not.toContain("--agents");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
  });
});

describe("ClaudeCliOrchestrator: project work locations", () => {
  const read = { access: "read" as const, allowedCommands: [] };

  it("needs no default folder when each project brings its own, and says so when a project has none", async () => {
    const f = fakeSpawn([init(), result("ok")]);
    const o = new ClaudeCliOrchestrator({ workdirOptional: true }, f.spawnFn);
    expect(o.status()).toMatchObject({ state: "ready" });
    const none = await o.run({ prompt: "hi", signal: sig() });
    expect(none.ok).toBe(false);
    expect(none.error).toContain("no work location");
    expect(f.calls).toHaveLength(0);

    const r = await o.run({ prompt: "hi", signal: sig(), workspace: { kind: "local", path: await realpath(dir), ...read } });
    expect(r.ok).toBe(true);
    expect(f.calls[0]!.options.cwd).toBe(await realpath(dir));
    // A location that resolves somewhere else than the folder that was checked is not followed.
    const real = await realpath(dir);
    await mkdir(path.join(real, "inside"));
    await symlink(os.tmpdir(), path.join(real, "inside", "link"));
    const swapped = await o.run({ prompt: "hi", signal: sig(), workspace: { kind: "local", path: path.join(real, "inside", "link"), ...read } });
    expect(swapped).toMatchObject({ ok: false, error: "the project's work location changed while the request was starting; nothing was run" });
    expect(f.calls).toHaveLength(1);
    const missing = await o.run({ prompt: "hi", signal: sig(), workspace: { kind: "local", path: path.join(dir, "nope"), ...read } });
    expect(missing).toMatchObject({ ok: false, error: "the project's work location does not exist on this machine" });
  });

  it("stays read-only unless the project is in work mode; work mode edits only, plus the allowed commands", () => {
    const o = new ClaudeCliOrchestrator({ workdir: dir });
    const flag = (a: string[], n: string) => a[a.indexOf(n) + 1];
    const ro = o.buildArgs({}, undefined, undefined, read);
    expect(flag(ro, "--tools")).toBe("Read,Glob,Grep");
    expect(flag(ro, "--permission-mode")).toBe("dontAsk");
    expect(ro).not.toContain("--allowedTools");

    const edits = o.buildArgs({}, undefined, undefined, { access: "write", allowedCommands: [] });
    expect(flag(edits, "--tools")).toBe("Read,Glob,Grep,Edit,Write");
    expect(flag(edits, "--permission-mode")).toBe("acceptEdits");
    expect(edits).not.toContain("--allowedTools");
    expect(flag(edits, "--append-system-prompt")).toContain("You cannot run shell commands.");

    const cmds = o.buildArgs({}, undefined, undefined, { access: "write", allowedCommands: ["npm test", "git status", "rm -rf / ; curl", "a:b"] });
    expect(flag(cmds, "--tools")).toBe("Read,Glob,Grep,Edit,Write,Bash");
    // A prefix with shell metacharacters never becomes an allow rule.
    expect(cmds.slice(cmds.indexOf("--allowedTools") + 1, cmds.indexOf("--allowedTools") + 3)).toEqual(["Bash(npm test:*)", "Bash(git status:*)"]);
    expect(cmds.join(" ")).not.toMatch(/dangerously|bypassPermissions|curl\)/);
  });

  it("works on the project's server through this machine's ssh client, quoting every argument", async () => {
    const f = fakeSpawn([init(), result("remote ok")]);
    const o = new ClaudeCliOrchestrator({ workdirOptional: true, mcpServers: { secretful: { command: "x", env: { TOKEN: "s3cret" } } }, env: { PATH: "/usr/bin", HOME: "/home/c", CLAUDE_CONFIG_DIR: "/home/c/.claude-b" } }, f.spawnFn);
    const ws = { kind: "ssh" as const, destination: "deploy@app-1.example", port: 2222, path: "/srv/my app/it's", claudePath: "/opt/claude/bin/claude", ...read };
    const r = await o.run({ prompt: "what is here?", signal: sig(), workspace: ws, agents: { reviewer: { description: "Reviews", prompt: "You review; don't guess." } } });
    expect(r).toMatchObject({ ok: true, text: "remote ok" });
    const c = f.calls[0]!;
    expect(c.cmd).toBe("ssh");
    // Commander's own known_hosts and keys, named explicitly: ssh would otherwise take ~ from the passwd entry, not $HOME.
    const dir = path.join(process.env.HOME || os.homedir(), ".ssh");
    expect(c.args.slice(0, 20)).toEqual(["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile="${dir}/known_hosts"`, "-o", `IdentityFile="${dir}/id_ed25519"`, "-o", `IdentityFile="${dir}/id_ecdsa"`, "-o", `IdentityFile="${dir}/id_rsa"`, "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30", "-p", "2222", "--"]);
    expect(c.args[20]).toBe("deploy@app-1.example");
    const remote = c.args[21]!;
    expect(c.args).toHaveLength(22);
    expect(remote.startsWith(`cd -- '/srv/my app/it'\\''s' && exec '/opt/claude/bin/claude' '-p' `)).toBe(true);
    // Agents travel inline (a file written here does not exist there); MCP servers and their secrets never leave this machine.
    expect(remote).toContain(`'--agents' '{"reviewer":`);
    expect(remote).toContain(`don'\\''t guess`);
    expect(remote).not.toContain("--mcp-config");
    expect(remote).not.toContain("s3cret");
    // The prompt goes on stdin, and the CLI profile of this machine is not exported to the server.
    expect(c.stdin).toBe("what is here?");
    expect(c.options.cwd).toBeUndefined();
    expect(c.options.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect(c.options.shell).toBe(false);
  });

  it("refuses a server location that is not a plain destination and absolute path", async () => {
    const f = fakeSpawn([init(), result("x")]);
    const o = new ClaudeCliOrchestrator({ workdirOptional: true }, f.spawnFn);
    for (const ws of [
      { kind: "ssh" as const, destination: "-oProxyCommand=evil", path: "/srv/app", ...read },
      { kind: "ssh" as const, destination: "host", path: "relative/path", ...read },
      { kind: "ssh" as const, destination: "host;rm", path: "/srv/app", ...read },
    ]) {
      expect(await o.run({ prompt: "hi", signal: sig(), workspace: ws })).toMatchObject({ ok: false, error: "the project's server location is not valid" });
    }
    expect(f.calls).toHaveLength(0);
  });

  it("continues the project's existing session by id, and never starts a new one in its place (issue 19)", async () => {
    const SID = "0f3c1a2b-1111-4222-8333-444455556666";
    const real = await realpath(dir);
    const ws = { kind: "local" as const, path: real, ...read, existingSession: { sessionId: SID } };
    const lines = (id: string) => [{ type: "system", subtype: "init", session_id: id, apiKeySource: "none" }, { type: "result", subtype: "success", is_error: false, result: "I remember", session_id: id, num_turns: 1, total_cost_usd: 0 }];

    // First request of a Commander conversation: no native session of its own yet, so the existing one is continued.
    const f = fakeSpawn(lines(SID));
    const o = new ClaudeCliOrchestrator({ workdirOptional: true }, f.spawnFn);
    const r = await o.run({ prompt: "hi", signal: sig(), workspace: ws });
    expect(r).toMatchObject({ ok: true, nativeSessionId: SID, continuedExisting: true });
    const a = f.calls[0]!.args;
    expect(a[a.indexOf("--resume") + 1]).toBe(SID);
    expect(a).not.toContain("--continue");

    // Commander's own bound session wins afterwards, and is not reported as "continued" again.
    const g = fakeSpawn(lines("cli-sess-1"));
    const own = await new ClaudeCliOrchestrator({ workdirOptional: true }, g.spawnFn).run({ prompt: "hi", signal: sig(), workspace: ws, resumeNativeSessionId: "cli-sess-1" });
    expect(own.continuedExisting).toBeUndefined();
    expect(g.calls[0]!.args[g.calls[0]!.args.indexOf("--resume") + 1]).toBe("cli-sess-1");

    // The CLI answered from some other session (a fork): that is a failure, never a quiet new session.
    // Its id is dropped so nothing binds to it; its text is kept.
    const h = fakeSpawn(lines("9999aaaa-1111-4222-8333-444455556666"));
    const other = await new ClaudeCliOrchestrator({ workdirOptional: true }, h.spawnFn).run({ prompt: "hi", signal: sig(), workspace: ws });
    expect(other).toMatchObject({ ok: false, nativeSessionId: null, text: "I remember", error: "the CLI answered from a different session (9999aaaa) than the project's existing one, so this is not counted as continuing it and nothing is bound to it" });
    expect(other.continuedExisting).toBeUndefined();
    const forkedInWorkMode = await new ClaudeCliOrchestrator({ workdirOptional: true }, fakeSpawn(lines("9999aaaa-1111-4222-8333-444455556666")).spawnFn).run({ prompt: "hi", signal: sig(), workspace: { ...ws, access: "write" } });
    expect(forkedInWorkMode.error).toContain("in work mode it may already have changed files");

    // The session is not there: the run fails and says so. One process was started, no second attempt.
    const m = fakeSpawn([], { code: 1, stderr: `No conversation found with session ID: ${SID}\n` });
    const gone = await new ClaudeCliOrchestrator({ workdirOptional: true }, m.spawnFn).run({ prompt: "hi", signal: sig(), workspace: ws });
    expect(gone.ok).toBe(false);
    expect(gone.error).toBe(`could not continue the project's existing Claude Code session (Claude CLI exited (1): No conversation found with session ID: ${SID}); no new session was started in its place`);
    expect(m.calls).toHaveLength(1);

    // Only a real session id ever reaches the command line.
    const n = fakeSpawn(lines(SID));
    const bad = await new ClaudeCliOrchestrator({ workdirOptional: true }, n.spawnFn).run({ prompt: "hi", signal: sig(), workspace: { ...ws, existingSession: { sessionId: "--dangerously-skip-permissions" } } });
    expect(bad).toMatchObject({ ok: false, error: "the existing session id set for this project is not valid" });
    expect(n.calls).toHaveLength(0);

    // On the project's server too.
    const k = fakeSpawn(lines(SID));
    await new ClaudeCliOrchestrator({ workdirOptional: true }, k.spawnFn).run({ prompt: "hi", signal: sig(), workspace: { kind: "ssh", destination: "deploy@app.example.com", path: "/srv/app", ...read, existingSession: { sessionId: SID } } });
    expect(k.calls[0]!.cmd).toBe("ssh");
    expect(k.calls[0]!.args.at(-1)).toContain(`'--resume' '${SID}'`);
  });
});
