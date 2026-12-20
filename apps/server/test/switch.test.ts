import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Dispatcher } from "../src/comms/dispatcher";
import { type AgentIdentity, AgentRegistry } from "../src/comms/identity";
import { CommsJournal } from "../src/comms/journal";
import { SwitchEngine, type SwitchRuntime } from "../src/direct/switch";
import { channelMcpConfig, envHooksSettings, httpHooksSettings, type LaunchFlag, nativeHooksSettings, parseLaunchArgv, runCommand } from "../src/direct/tmux";

/*
 * The switch operation against a simulated runtime (no tmux, no Claude Code): every step's evidence
 * is controlled, so refusals, crashes and recovery are exercised deterministically. The end-to-end run
 * through real tmux and the docker helper's fixed lines is in switch-tmux.test.ts.
 */

const ID = "0f0f0f0f-1111-2222-3333-444444444444";
const idle = readFileSync(path.join(__dirname, "fixtures", "panes", "claude-idle.txt"), "utf8").split("\n");
const busy = readFileSync(path.join(__dirname, "fixtures", "panes", "claude-busy.txt"), "utf8").split("\n");

class FakeRuntime implements SwitchRuntime {
  /** The process in the pane: null = none. */
  proc: { sessionId: string; config: string; pid: number; argv: string[] } | null = { sessionId: ID, config: ".claude", pid: 4242, argv: ["/home/u/.local/bin/claude", "--resume", ID, "--model", "opus"] };
  screen = idle;
  auth: Record<string, Record<string, unknown>> = { ".claude-b": { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" } };
  transcripts: Record<string, string> = { ".claude": "turn1\n" };
  parkIgnored = false;
  /** A process that survives the stop outside every pane (reparented): only the pid check sees it. */
  survivor: number | null = null;
  sessionExists = true;
  crashOnLaunch = false;
  channelFails = false;
  calls: string[] = [];
  channelCall: { at: number; pending: boolean } | null = null;
  promoted = 0;
  discarded = 0;
  async accounts() {
    return [".claude", ".claude-b", ".claude-c", ".claude-d"].map((config) => ({ config, signedIn: true }));
  }
  async authStatus(_p: string, _s: string, _n: string, config: string) {
    this.calls.push(`auth ${config}`);
    return { ok: true as const, status: this.auth[config] ?? { loggedIn: false, authMethod: "none", apiProvider: "firstParty" } };
  }
  async snapshot() {
    return this.proc;
  }
  async pane() {
    if (!this.sessionExists) return { command: "", lines: null, dead: true };
    return { command: this.proc ? "claude" : "sleep", lines: this.proc ? this.screen : ["$ "] };
  }
  async alive(_p: string, _s: string, _n: string, pid: number) {
    return pid === this.survivor || (this.proc?.pid === pid);
  }
  async park() {
    this.calls.push("park");
    if (!this.parkIgnored) this.proc = null;
  }
  async transfer(_p: string, _s: string, _n: string, id: string, from: string, to: string) {
    this.calls.push(`xfer ${from}->${to}`);
    const src = this.transcripts[from];
    if (src === undefined || id !== ID) return { code: "3", manifest: [] };
    const dst = this.transcripts[to];
    if (dst !== undefined && dst !== src && !src.startsWith(dst)) return { code: "4", manifest: [`conflict p`] };
    this.transcripts[to] = src;
    return { code: "0", manifest: [`copied p ${src.length}`, "subagents 2"] };
  }
  async launch(_p: string, _s: string, _n: string, id: string, config: string, flags: LaunchFlag[]) {
    this.calls.push(`launch ${config} ${JSON.stringify(flags)}`);
    if (this.crashOnLaunch) throw new Error("Commander stopped here");
    this.sessionExists = true;
    this.proc = { sessionId: id, config, pid: 5000 + this.calls.length, argv: ["/home/u/.local/bin/claude", "--resume", id, ...flags.flat().filter((x): x is string => x !== undefined)] };
    this.screen = idle;
    // The new runtime connects to the channel with the prepared token, and adds to the conversation.
    this.channelCall = { at: Date.now() + 1, pending: false };
    this.transcripts[config] = `${this.transcripts[config] ?? ""}turn-on-${config}\n`;
  }
  async commit() {
    this.calls.push("commit");
  }
  path() {
    return "/srv/app";
  }
  channel = {
    memberOf: () => ({ id: "am_0000000000000001" }),
    prepare: async (_a: AgentIdentity, _p: string, config: string) => (this.calls.push(`prepare ${config}`), this.channelFails ? { ok: false as const, reason: "claude mcp add exited with 1" } : { ok: true as const }),
    promote: async () => void this.promoted++,
    discard: async () => void this.discarded++,
    reinstall: async (_a: AgentIdentity, _p: string, config: string) => (this.calls.push(`reinstall ${config}`), { ok: true as const }),
    lastCall: () => this.channelCall,
  };
  async independentWorkers() {
    return [{ name: "GLM coder lane", kind: "glm-lane", evidence: "own service" }];
  }
}

describe("account switch: recoverable operation (simulated runtime)", () => {
  let root: string;
  let store: CommanderStore;
  let rt: FakeRuntime;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "switch-"));
    store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" });
    rt = new FakeRuntime();
  });
  afterEach(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });

  async function setup(over: Partial<{ verifyTimeoutMs: number }> = {}) {
    const agents = await AgentRegistry.load(store.files);
    const journal = await CommsJournal.open(store.files);
    const dispatcher = new Dispatcher({ journal, agents, transport: { observe: async () => ({ command: "claude", lines: rt.proc ? rt.screen : null }), paste: async () => {}, enter: async () => {} }, policy: { paused: () => false, projectStatus: async () => "active", control: () => "none" }, canReceive: () => true, sleep: async () => {} });
    let a = await agents.observe({ projectId: "prj_1", name: "orch", origin: "native", source: "auto-lane1", session: "orch", host: { kind: "docker" }, nativeSessionId: ID, account: ".claude" });
    await agents.setState(a.agentId, "active", "test");
    a = agents.get(a.agentId)!;
    const engine = await SwitchEngine.load({ files: store.files, agents, dispatcher, runtime: rt, paused: () => false, control: () => "none", sleep: async () => {}, verifyTimeoutMs: 50, ...over });
    return { agents, dispatcher, engine, a };
  }
  const by = { kind: "owner", id: "owner", name: "Modar" };

  it("follows the running process when Commander's record of the account is out of date", async () => {
    const { agents, engine, a } = await setup();
    // The session was moved to .claude-c outside Commander; the identity still says .claude.
    rt.proc = { ...rt.proc!, config: ".claude-c" };
    rt.transcripts[".claude-c"] = "turn1\n";
    const op = await engine.request({ agent: a, to: ".claude-b", by });
    const done = (await engine.settle(op.id))!;
    expect(done.step).toBe("committed");
    expect(done.from).toBe(".claude-c");
    expect(rt.calls).toContain("xfer .claude-c->.claude-b");
    expect(agents.get(a.agentId)!.binding).toMatchObject({ state: "active", account: ".claude-b" });
  });

  it("refuses, without changing anything, when the session already runs under the target", async () => {
    const { agents, engine, a } = await setup();
    rt.proc = { ...rt.proc!, config: ".claude-b" };
    const op = await engine.request({ agent: a, to: ".claude-b", by });
    const done = (await engine.settle(op.id))!;
    expect(done.step).toBe("refused");
    expect(done.failure?.reason).toMatch(/already runs under .claude-b/);
    expect(rt.calls).not.toContain("park");
    expect(agents.get(a.agentId)!.binding).toMatchObject({ state: "active", account: ".claude-b" });
  });

  it("idle A -> B: preserves conversation, flags and channel; holds messages; fences the old runtime; reports workers", async () => {
    const { agents, dispatcher, engine, a } = await setup();
    const op = await engine.request({ agent: a, to: ".claude-b", by });
    const done = (await engine.settle(op.id))!;
    expect(done.step).toBe("committed");
    expect(done.history.map((h) => `${h.step}:${h.outcome}`)).toEqual(expect.arrayContaining(["preflight:ok", "safe_point:ok", "old_stopped:ok", "transferred:ok", "launched:ok", "verified:ok", "committed:ok"]));
    // Order: the target's channel is prepared before the source stops; the old runtime stops before the new one starts.
    const order = rt.calls.filter((c) => /^(prepare|park|launch)/.test(c)).map((c) => c.split(" ")[0]);
    expect(order).toEqual(["prepare", "park", "launch"]);
    expect(rt.calls).toContain(`launch .claude-b ${JSON.stringify([["--model", "opus"]])}`);
    expect(rt.promoted).toBe(1);
    expect(rt.proc).toMatchObject({ sessionId: ID, config: ".claude-b" });
    const after = agents.get(a.agentId)!;
    expect(after.binding).toMatchObject({ state: "active", account: ".claude-b", nativeSessionId: ID });
    expect(after.binding.generation).toBe(a.binding.generation + 1);
    expect(done.auth?.verdict).toMatch(/own login/);
    expect(done.quota).toBe("unknown");
    expect(done.workers).toEqual([
      expect.objectContaining({ kind: "claude-subagent", state: "completed" }),
      expect.objectContaining({ kind: "glm-lane", state: "surviving" }),
    ]);
    expect(dispatcher.list()).toEqual([]);
  });

  it("refuses before touching the source: target not signed in, inherited auth route, missing transcript, channel setup failure", async () => {
    const { agents, engine, a } = await setup();
    const fail = async (to: string) => (await engine.settle((await engine.request({ agent: agents.get(a.agentId)!, to, by })).id))!;
    const notSigned = await fail(".claude-c");
    expect(notSigned.step).toBe("refused");
    expect(notSigned.failure?.reason).toMatch(/not signed in/);
    rt.auth[".claude-d"] = { loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" };
    const inherited = await fail(".claude-d");
    expect(inherited.failure?.reason).toMatch(/oauth_token.*not this account folder's own login/);
    rt.transcripts = {};
    const missing = await fail(".claude-b");
    expect(missing.failure?.reason).toMatch(/no transcript/);
    rt.transcripts = { ".claude": "turn1\n" };
    rt.channelFails = true;
    const chan = await fail(".claude-b");
    expect(chan.failure?.reason).toMatch(/Agent Channel could not be set up/);
    // None of them stopped or relaunched anything, and the session is released.
    expect(rt.calls.filter((c) => c === "park" || c.startsWith("launch"))).toEqual([]);
    expect(rt.proc?.config).toBe(".claude");
    expect(agents.get(a.agentId)!.binding.state).toBe("active");
    // Refused: finished, nothing to recover, and it does not block the next request.
    for (const op of [notSigned, inherited, missing, chan]) expect(op).toMatchObject({ step: "refused", failure: { recovery: [] } });
  });

  it("refuses a busy session unless interruption was chosen, and a session waiting on a prompt", async () => {
    const { engine, a, agents } = await setup();
    rt.screen = busy;
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.failure?.reason).toMatch(/not idle/);
    expect(op.step).toBe("refused");
    const op2 = (await engine.settle((await engine.request({ agent: agents.get(a.agentId)!, to: ".claude-b", by, mode: "interrupt" })).id))!;
    expect(op2.step).toBe("committed");
    expect(op2.workers?.[0]).toMatchObject({ state: "unknown" });
    expect(op2.history.at(-1)!.detail).toMatch(/interrupted turn must be checked/);
  });

  it("one switch per agent at a time", async () => {
    const { engine, a } = await setup();
    rt.crashOnLaunch = true;
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.step).toBe("failed");
    await expect(engine.request({ agent: a, to: ".claude-b", by })).rejects.toThrow(/waiting for recovery/);
  });

  it("a running session whose Claude Code process cannot be identified is not treated as stopped", async () => {
    const { engine, a } = await setup();
    rt.proc = null; // e.g. Claude Code runs in another window, or registered no session file
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.step).toBe("refused");
    expect(op.failure?.reason).toMatch(/no Claude Code process was identified/);
    expect(rt.calls.some((c) => c === "park" || c.startsWith("launch"))).toBe(false);
  });

  it("a stopped session (no tmux session) can still be switched, with the last known flags", async () => {
    const { engine, a } = await setup();
    rt.proc = null;
    rt.sessionExists = false;
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.step).toBe("committed");
    expect(rt.calls).not.toContain("park");
  });

  it("an old process that survives the stop outside the pane is caught by its pid", async () => {
    const { engine, a } = await setup();
    rt.survivor = 4242;
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.step).toBe("failed");
    expect(op.failure?.reason).toMatch(/still running/);
    expect(rt.calls.some((c) => c.startsWith("launch"))).toBe(false);
    expect(op.failure?.recovery).toEqual(["retry", "rollback"]);
  });

  it("never lets two runtimes run: if the old process does not stop, the switch stops there", async () => {
    const { engine, a } = await setup();
    rt.parkIgnored = true;
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.step).toBe("failed");
    expect(op.failure?.reason).toMatch(/still running/);
    expect(rt.calls.some((c) => c.startsWith("launch"))).toBe(false);
    expect(rt.promoted).toBe(0);
  });

  it("a Commander crash during cutover is reported as interrupted, not as success, and retry finishes it", async () => {
    const first = await setup();
    rt.crashOnLaunch = true;
    const op = (await first.engine.settle((await first.engine.request({ agent: first.a, to: ".claude-b", by })).id))!;
    expect(op.reached).toBe("transferred");
    // Simulate the process dying mid-operation: an unfinished step on disk, then a restart.
    const raw = await store.files.readJson(["settings", "switch-operations.json"], (await import("zod")).z.any());
    raw.operations[0].step = "launched";
    raw.operations[0].reached = "transferred";
    delete raw.operations[0].failure;
    await store.files.writeJson(["settings", "switch-operations.json"], (await import("zod")).z.any(), raw);
    const again = await SwitchEngine.load({ files: store.files, agents: first.agents, dispatcher: first.dispatcher, runtime: rt, paused: () => false, control: () => "none", sleep: async () => {}, verifyTimeoutMs: 50 });
    const loaded = again.get(op.id)!;
    expect(loaded.step).toBe("interrupted");
    expect(loaded.failure?.recovery).toEqual(["retry", "rollback"]);
    expect(first.agents.get(first.a.agentId)!.binding.state).toBe("switching");
    rt.crashOnLaunch = false;
    await again.recover(op.id, "retry", "Modar");
    expect((await again.settle(op.id))!.step).toBe("committed");
    expect(rt.calls.filter((c) => c === "park")).toHaveLength(1);
  });

  it("verification failure keeps the operation open; rollback copies the target's turns back and restores the source", async () => {
    const { engine, a, agents } = await setup();
    const realLaunch = rt.launch.bind(rt);
    rt.launch = async (...args) => {
      await realLaunch(...args);
      rt.channelCall = null; // the new runtime never reaches the channel
    };
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.step).toBe("failed");
    expect(op.failure?.reason).toMatch(/not verified: the new runtime never called the Agent Channel/);
    expect(agents.get(a.agentId)!.binding.state).toBe("switching");
    rt.launch = realLaunch;
    await engine.recover(op.id, "rollback", "Modar");
    const back = (await engine.settle(op.id))!;
    expect(back.step).toBe("rolled_back");
    expect(rt.calls).toContain("xfer .claude-b->.claude");
    expect(rt.transcripts[".claude"]).toContain("turn-on-.claude-b");
    expect(rt.calls).toContain("reinstall .claude");
    expect(rt.proc).toMatchObject({ config: ".claude", sessionId: ID });
    expect(agents.get(a.agentId)!.binding).toMatchObject({ state: "active", account: ".claude" });
  });
});

describe("verification after the launch (simulated runtime)", () => {
  let root: string;
  let store: CommanderStore;
  let rt: FakeRuntime;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "switch-v-"));
    store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" });
    rt = new FakeRuntime();
  });
  afterEach(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  const by = { kind: "owner", id: "owner", name: "Modar" };
  async function setup() {
    const agents = await AgentRegistry.load(store.files);
    const journal = await CommsJournal.open(store.files);
    const dispatcher = new Dispatcher({ journal, agents, transport: { observe: async () => ({ command: "claude", lines: rt.proc ? rt.screen : null }), paste: async () => {}, enter: async () => {} }, policy: { paused: () => false, projectStatus: async () => "active", control: () => "none" }, canReceive: () => true, sleep: async () => {} });
    const a = await agents.observe({ projectId: "prj_1", name: "orch", origin: "native", source: "auto-lane1", session: "orch", host: { kind: "docker" }, nativeSessionId: ID, account: ".claude" });
    await agents.setState(a.agentId, "active", "test");
    const engine = await SwitchEngine.load({ files: store.files, agents, dispatcher, runtime: rt, paused: () => false, control: () => "none", sleep: async () => {}, verifyTimeoutMs: 50 });
    return { engine, a: agents.get(a.agentId)! };
  }
  // What orch showed after its real switch: Claude Code's agents list instead of the input box.
  const AGENTS_VIEW = ["  architect                      24%", "  spec-writer                     6%", "  reviewer                        5%", "  security-reviewer               3%                ↓"];

  it("Claude Code showing another view after the launch (its agents list) is not a failed restoration", async () => {
    const { engine, a } = await setup();
    const realLaunch = rt.launch.bind(rt);
    rt.launch = async (...args) => {
      await realLaunch(...args);
      rt.screen = AGENTS_VIEW;
    };
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.step).toBe("committed");
    expect(op.history.find((h) => h.step === "verified" && h.outcome === "ok")?.detail).toMatch(/its screen shows another view/);
  });

  it("a sign-in prompt after the launch is a failed restoration", async () => {
    const { engine, a } = await setup();
    const realLaunch = rt.launch.bind(rt);
    rt.launch = async (...args) => {
      await realLaunch(...args);
      rt.screen = [" Select login method:", " ❯ 1. Claude account with subscription", "   2. Anthropic Console account"];
    };
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.step).toBe("failed");
    expect(op.failure?.reason).toMatch(/restoration not verified: its terminal shows/);
  });

  it("when only the channel is missing, the reason says which way it failed and the owner may accept the switch as is", async () => {
    const { engine, a } = await setup();
    const realLaunch = rt.launch.bind(rt);
    rt.launch = async (...args) => {
      await realLaunch(...args);
      rt.channelCall = null; // the runtime never connects under the new account
    };
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.step).toBe("failed");
    expect(op.failure?.reason).toMatch(/never called the Agent Channel: under \.claude-b Claude Code did not connect to it\. Type \/mcp/);
    expect(op.failure?.recovery).toEqual(["retry", "rollback", "accept"]);
    const kept = await engine.recover(op.id, "accept", "Modar");
    expect(kept.step).toBe("committed");
    expect(kept.warning).toMatch(/without the Agent Channel/);
  });

  it("a call with the session's replaced token is diagnosed as a stale channel setting", async () => {
    const { engine, a } = await setup();
    const realLaunch = rt.launch.bind(rt);
    let staleAt: number | null = null;
    (rt.channel as { lastStaleCall?: (id: string) => number | null }).lastStaleCall = () => staleAt;
    rt.launch = async (...args) => {
      await realLaunch(...args);
      rt.channelCall = null;
      staleAt = Date.now() + 5;
    };
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.failure?.reason).toMatch(/called the Agent Channel with an old token: the channel setting in \.claude-b is stale/);
  });

  it("a failure that is not only the channel cannot be accepted", async () => {
    const { engine, a } = await setup();
    const realLaunch = rt.launch.bind(rt);
    rt.launch = async (...args) => {
      await realLaunch(...args);
      rt.screen = [" Select login method:", " ❯ 1. Claude account with subscription"];
    };
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.failure?.recovery).toEqual(["retry", "rollback"]);
    await expect(engine.recover(op.id, "accept", "Modar")).rejects.toThrow(/possible now/);
  });

  it("no call seen, but Claude Code's own check under the target account connects with this session's token: verified", async () => {
    const { engine, a } = await setup();
    const realLaunch = rt.launch.bind(rt);
    rt.launch = async (...args) => {
      await realLaunch(...args);
      rt.channelCall = null;
    };
    (rt.channel as unknown as { check: unknown }).check = async () => ({ connected: true, owner: "this-session", line: "commander: https://x/agent-channel/mcp (HTTP) - ✔ Connected" });
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.step).toBe("committed");
    expect(op.history.find((h) => h.step === "verified" && h.outcome === "ok")?.detail).toMatch(/Claude Code's own check connected/);
  });

  it("retry: the check says the folder holds an old token, so the channel is set again and the runtime started once more", async () => {
    const { engine, a } = await setup();
    const realLaunch = rt.launch.bind(rt);
    let launches = 0;
    rt.launch = async (...args) => {
      await realLaunch(...args);
      launches++;
      if (launches === 1) rt.channelCall = null;
    };
    let checks = 0;
    (rt.channel as unknown as { check: unknown }).check = async () => (checks++, { connected: false, owner: "replaced", line: "commander: … - × Failed" });
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.failure?.reason).toMatch(/holds this session's old token/);
    await engine.recover(op.id, "retry", "Modar");
    const done = (await engine.settle(op.id))!;
    expect(done.step).toBe("committed");
    expect(rt.calls).toContain("reinstall .claude-b");
    expect(launches).toBe(2);
  });

  it("retry with no sign of a channel call starts the runtime once more so it connects, and shows as running meanwhile", async () => {
    const { engine, a } = await setup();
    const realLaunch = rt.launch.bind(rt);
    let launches = 0;
    rt.launch = async (...args) => {
      await realLaunch(...args);
      launches++;
      if (launches === 1) rt.channelCall = null; // the call at its start was lost (Commander restarted)
    };
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.step).toBe("failed");
    const running = await engine.recover(op.id, "retry", "Modar");
    expect(running.step).not.toBe("failed");
    expect(running.failure).toBeUndefined();
    await expect(engine.recover(op.id, "retry", "Modar")).rejects.toThrow(/still running/);
    const done = (await engine.settle(op.id))!;
    expect(done.step).toBe("committed");
    expect(launches).toBe(2);
    expect(done.history.some((h) => /starting it again on the same account and conversation/.test(h.detail))).toBe(true);
  });

  it("retry after the launch counts the channel call the new runtime made at its start", async () => {
    const { engine, a } = await setup();
    const realLaunch = rt.launch.bind(rt);
    let launchedAt = 0;
    rt.launch = async (...args) => {
      await realLaunch(...args);
      launchedAt = Date.now();
      rt.channelCall = null; // not seen within the first verification window
    };
    const op = (await engine.settle((await engine.request({ agent: a, to: ".claude-b", by })).id))!;
    expect(op.step).toBe("failed");
    expect(op.reached).toBe("launched");
    // The runtime's call at its start arrives (or is read back from disk after a Commander restart).
    rt.channelCall = { at: launchedAt + 10, pending: false };
    await new Promise((r) => setTimeout(r, 30));
    await engine.recover(op.id, "retry", "Modar");
    const done = (await engine.settle(op.id))!;
    expect(done.step).toBe("committed");
    expect(rt.calls.filter((c) => c.startsWith("launch"))).toHaveLength(1);
  });
});

describe("launch settings carried over by a switch", () => {
  it("keeps tl's agent definition and a session name; refuses what it does not know", () => {
    expect(parseLaunchArgv(["claude", "--agent", "team-lead", "-n", "tl", "--model", "opus"])).toEqual({ flags: [["--agent", "team-lead"], ["--name", "tl"], ["--model", "opus"]] });
    expect(parseLaunchArgv(["claude", "--agent=team-lead"])).toEqual({ flags: [["--agent", "team-lead"]] });
    expect(parseLaunchArgv(["claude", "--agent", "../x"])).toEqual({ unknown: ["--agent (value not allowed)"] });
    expect(parseLaunchArgv(["claude", "--append-system-prompt", "secret text", "--settings={\"k\":\"v\"}"])).toEqual({ unknown: ["--append-system-prompt", "--settings"] });
    // A session Commander started with its hooks: its own --settings is not carried (the start adds it again when the
    // hooks are on); a changed or foreign one is still refused.
    const own = nativeHooksSettings("https://ai.example/agent-channel/hooks", ".claude-second", "tl");
    const mine = channelMcpConfig("https://ai.example/agent-channel/mcp", ".claude-second", "tl");
    expect(parseLaunchArgv(["claude", "--resume", "0f0f0f0f-1111-2222-3333-444444444444", "--agent", "team-lead", "--settings", own])).toEqual({ flags: [["--agent", "team-lead"]] });
    expect(parseLaunchArgv(["claude", "--agent", "team-lead", `--settings=${own}`])).toEqual({ flags: [["--agent", "team-lead"]] });
    expect(parseLaunchArgv(["claude", "--settings", own.replace('"timeout":10', '"timeout":10,"x":1')])).toEqual({ unknown: ["--settings"] });
    // A session started with the earlier http form is still restartable; the new form is a command hook outside the sandbox.
    expect(parseLaunchArgv(["claude", "--agent", "team-lead", "--settings", httpHooksSettings("https://ai.example/agent-channel/hooks")])).toEqual({ flags: [["--agent", "team-lead"]] });
    expect(JSON.parse(own).hooks.Stop[0].hooks[0]).toEqual({ type: "command", command: 'curl -sf --noproxy "*" --max-time 9 -X POST -H "content-type: application/json" -H "Authorization: Bearer $(cat "$HOME/.claude-second/commander-channel-tl.token" 2>/dev/null)" --data-binary @- https://ai.example/agent-channel/hooks || exit 1', timeout: 10 });
    expect(parseLaunchArgv(["claude", "--settings", envHooksSettings("https://ai.example/agent-channel/hooks")])).toEqual({ flags: [] });
    // The session's own channel setting: not carried either (the start adds it again); another one is unknown.
    expect(JSON.parse(mine)).toEqual({ mcpServers: { commander: { type: "http", url: "https://ai.example/agent-channel/mcp", headersHelper: 'printf "{\\"Authorization\\":\\"Bearer %s\\"}" "$(cat "$HOME/.claude-second/commander-channel-tl.token" 2>/dev/null)"' } } });
    expect(parseLaunchArgv(["claude", "--agent", "team-lead", "--mcp-config", mine, "--settings", own])).toEqual({ flags: [["--agent", "team-lead"]] });
    expect(parseLaunchArgv(["claude", "--mcp-config", mine.replace("/mcp\"", "/x\"")])).toEqual({ unknown: ["--mcp-config"] });
    expect(parseLaunchArgv(["claude", "--mcp-config", '{"mcpServers":{}}'])).toEqual({ unknown: ["--mcp-config"] });
    expect(parseLaunchArgv(["claude", "--settings", own.replace(" || exit 1", "; id || exit 1")])).toEqual({ unknown: ["--settings"] });
    expect(parseLaunchArgv(["claude", "--settings", own.replaceAll("https://ai.example/", "https://evil.example/").replace("agent-channel/hooks", "x")])).toEqual({ unknown: ["--settings"] });
    const line = runCommand({ id: ID, config: ".claude-second" }, ".claude", [["--agent", "team-lead"], ["--name", "team lead"]]);
    expect(line).toMatch(/claude --resume [0-9a-f-]{36} --agent 'team-lead' --name 'team lead'$/);
  });
});

describe("the channel remembers a runtime's last call across restarts", () => {
  it("keeps the last call time on disk (throttled) and reads it back after a reload", async () => {
    const { ChannelService } = await import("../src/channel/service");
    const root = await mkdtemp(path.join(os.tmpdir(), "chan-"));
    const store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" });
    try {
      const deps = { store, paused: () => false, notify: () => {} };
      const ch = await ChannelService.load(deps);
      const { member, token } = await ch.connect({ projectId: "prj_1", name: "orch", source: "auto-lane1", session: "orch" });
      expect(ch.authenticate(token)).not.toBeNull();
      await new Promise((r) => setTimeout(r, 50));
      const again = await ChannelService.load(deps);
      const seen = again.lastCall(member.id);
      expect(seen).not.toBeNull();
      expect(Date.now() - seen!.at).toBeLessThan(10_000);
    } finally {
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("a runtime presenting a replaced channel token", () => {
  it("is refused and remembered as a stale channel setting of that session", async () => {
    const { ChannelService } = await import("../src/channel/service");
    const root = await mkdtemp(path.join(os.tmpdir(), "chan-stale-"));
    const store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" });
    try {
      const ch = await ChannelService.load({ store, paused: () => false, notify: () => {} });
      const { member, token: oldToken } = await ch.connect({ projectId: "prj_1", name: "orch", source: "auto-lane1", session: "orch" });
      const newToken = await ch.prepareRotation(member.id);
      await ch.promoteRotation(member.id);
      expect(ch.authenticate(newToken)).not.toBeNull();
      expect(ch.lastStaleCall(member.id)).toBeNull();
      expect(ch.authenticate(oldToken)).toBeNull();
      expect(ch.lastStaleCall(member.id)).not.toBeNull();
    } finally {
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("start line after a switch", () => {
  it("turns off Claude Code's other-account dialog, so the moved conversation continues on the new account", () => {
    const line = runCommand({ id: ID, config: ".claude-b" }, ".claude-b", [["--agent", "team-lead"]]);
    expect(line).toContain('CLAUDE_CONFIG_DIR="$HOME/.claude-b" CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 claude --resume');
    expect(runCommand({ id: ID, config: ".claude" }, ".claude")).toContain("-u CLAUDE_CONFIG_DIR CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 claude --resume");
  });
});
