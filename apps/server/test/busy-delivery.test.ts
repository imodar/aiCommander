import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import { afterEach, describe, expect, it } from "vitest";
import { hooksHandler, Lifecycle } from "../src/channel/hooks";
import { Dispatcher } from "../src/comms/dispatcher";
import { AgentRegistry } from "../src/comms/identity";
import { CommsJournal } from "../src/comms/journal";

/*
 * A busy session (nothing may be typed into it) learns about waiting messages through Commander's hooks:
 * after a tool call (by priority), at its turn's end; the owner's STOP refuses its tool calls. Verified
 * on real Claude Code 2.1.334 too (docs/COMMS.md); these tests pin the server side.
 */
describe("busy-agent delivery and STOP through Commander's hooks", () => {
  let root: string | null = null;
  let server: Server | null = null;
  afterEach(async () => {
    server?.close();
    server = null;
    if (root) await rm(root, { recursive: true, force: true });
    root = null;
  });

  async function setup() {
    root = await mkdtemp(path.join(os.tmpdir(), "busy-"));
    const store = await CommanderStore.open(root, { filesystemPolicy: "warn" } as never);
    const journal = await CommsJournal.open(store.files);
    const agents = await AgentRegistry.load(store.files);
    const tl = await agents.observe({ projectId: "prj_1", name: "tl", origin: "native", source: "lane1", session: "tl", host: { kind: "docker", container: "lane1" }, nativeSessionId: "11111111-1111-4111-8111-111111111111", account: ".claude" });
    await agents.setState(tl.agentId, "active", "test");
    let control: "none" | "hold" | "freeze" | "stop" = "none";
    const typed: string[] = [];
    const d = new Dispatcher({
      journal,
      agents,
      transport: { observe: async () => ({ command: "claude", lines: ["✻ Working… (esc to interrupt)"] }), paste: async (_a, t) => void typed.push(t), enter: async () => void typed.push("<Enter>") },
      policy: { paused: () => false, projectStatus: async () => "active", control: () => control },
      canReceive: () => true,
    });
    const recorded: Array<boolean | undefined> = [];
    const channel = { authenticate: (t: string, o: { record?: boolean }) => (recorded.push(o?.record), t === "acht_ok" ? { id: "am_1", projectId: "prj_1", name: "tl", source: "lane1", session: "tl" } : null) } as never;
    const handler = hooksHandler({ channel, identity: async () => agents.get(tl.agentId)!, dispatcher: d, lifecycle: new Lifecycle(), control: () => control, controlReason: () => "release day" });
    server = createServer(handler);
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/agent-channel/hooks`;
    const hook = async (ev: Record<string, unknown>, token = "acht_ok") => {
      const r = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(ev) });
      const text = await r.text();
      return { status: r.status, body: text ? JSON.parse(text) : null };
    };
    const send = (priority: "critical" | "high" | "normal" | "low", key: string, from: "agent" | "owner" = "agent") =>
      d.submit({ projectId: "prj_1", from: from === "owner" ? { kind: "owner", id: "owner", name: "Modar" } : { kind: "agent", id: "ag_orch", name: "orch" }, to: "tl", text: `msg ${key}`, idempotencyKey: `busy-${key}-0001`, priority });
    return { d, tl: agents.get(tl.agentId)!, hook, send, typed, recorded, setControl: (c: typeof control) => (control = c) };
  }

  it("a high message reaches a busy session after its next tool call, at most every 30 s; nothing is typed; the read stays the agent's own", async () => {
    const { d, hook, send, typed, recorded } = await setup();
    const m = await send("high", "h1");
    const a = await hook({ hook_event_name: "PostToolUse", tool_name: "Bash" });
    expect(a.body.hookSpecificOutput.additionalContext).toMatch(/^Commander inbox: 1 new message \(1 urgent\) from orch\. .*check_inbox/);
    expect(a.body.hookSpecificOutput.additionalContext).not.toContain("msg h1");
    expect((await hook({ hook_event_name: "PostToolUse", tool_name: "Bash" })).body).toBeNull();
    expect(d.get(m.message.id)).toMatchObject({ status: "woken", notices: 1 });
    expect(d.get(m.message.id)!.receivedAt).toBeUndefined();
    expect(typed).toEqual([]);
    expect(recorded.every((r) => r === false)).toBe(true);
    expect((await hook({ hook_event_name: "PostToolUse" }, "acht_wrong")).status).toBe(401);
  });

  it("low waits for the turn's end; normal is told mid-turn; the commander tools never trigger a notice", async () => {
    const { hook, send } = await setup();
    await send("low", "l1");
    expect((await hook({ hook_event_name: "PostToolUse", tool_name: "Read" })).body).toBeNull();
    const stop = await hook({ hook_event_name: "Stop", stop_hook_active: false });
    expect(stop.body).toMatchObject({ decision: "block", reason: expect.stringMatching(/Commander inbox: 1 new message from orch/) });
    expect((await hook({ hook_event_name: "Stop", stop_hook_active: true })).body).toBeNull();
    await send("normal", "n1");
    expect((await hook({ hook_event_name: "PostToolUse", tool_name: "mcp__commander__check_inbox" })).body).toBeNull();
    expect((await hook({ hook_event_name: "PostToolUse", tool_name: "Edit" })).body.hookSpecificOutput.additionalContext).toMatch(/2 new messages from orch/);
  });

  it("STOP refuses every tool except the commander inbox tools; lifted, tools run again", async () => {
    const { hook, setControl } = await setup();
    expect((await hook({ hook_event_name: "PreToolUse", tool_name: "Bash" })).body).toBeNull();
    setControl("stop");
    const denied = await hook({ hook_event_name: "PreToolUse", tool_name: "Bash" });
    expect(denied.body.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.stringMatching(/owner set STOP on this project \(release day\)/) });
    expect((await hook({ hook_event_name: "PreToolUse", tool_name: "mcp__commander__check_inbox" })).body).toBeNull();
    setControl("freeze");
    expect((await hook({ hook_event_name: "PreToolUse", tool_name: "Bash" })).body).toBeNull();
  });

  it("held messages are named with their reason, so an empty inbox never hides them", async () => {
    const { d, tl, send, setControl } = await setup();
    await d.submit({ projectId: "prj_1", from: { kind: "agent", id: "ag_orch", name: "orch" }, to: "tl", text: "resume GLM", action: "resume the GLM lane", idempotencyKey: "held-000001" });
    setControl("freeze");
    expect(await d.receive(tl)).toEqual([]);
    expect(await d.held(tl)).toEqual([expect.objectContaining({ from: "orch", kind: "request", reason: expect.stringMatching(/FREEZE/) })]);
    await send("normal", "plain");
    expect((await d.receive(tl)).map((m) => m.text)).toEqual(["msg plain"]);
    setControl("none");
    expect((await d.receive(tl)).map((m) => m.text)).toEqual(["resume GLM"]);
    expect(await d.held(tl)).toEqual([]);
  });
});
