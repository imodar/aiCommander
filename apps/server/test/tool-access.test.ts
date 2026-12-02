import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import { afterEach, describe, expect, it } from "vitest";
import { readAgentFile } from "../src/agents/project-agents";
import { Dispatcher, type WakeTransport } from "../src/comms/dispatcher";
import { type AgentIdentity, AgentRegistry } from "../src/comms/identity";
import { CommsJournal } from "../src/comms/journal";
import { WAKE_TEXT } from "../src/comms/pane";
import { agentFlag, missingInboxTools, ToolAccess, toolBlockText } from "../src/comms/tool-access";
import { ruleInboxToolsHidden, type AgentObs } from "../src/observe/incidents";

// The orchestrator definition exactly as it is in the project that hit this (frontmatter only).
const ORCH = `---
name: orchestrator
description: Runs the factory
tools: Agent(architect, spec-writer, db-architect, security-reviewer, reviewer, backend-dev, frontend-dev, test-engineer, platform-engineer, scout, scribe), Read, Grep, Glob, Bash, Write, Edit
model: opus
---
Body.
`;

describe("does the session's agent definition hide its inbox tools?", () => {
  it("reads --agent from the launch arguments", () => {
    expect(agentFlag(["--resume", "x", "--agent", "orchestrator", "--model", "opus"])).toBe("orchestrator");
    expect(agentFlag(["--agent=team-lead"])).toBe("team-lead");
    expect(agentFlag(["--model", "opus"])).toBeNull();
    expect(agentFlag(["--agent", "--model"])).toBeNull();
  });

  it("the real orchestrator tools line hides check_inbox and reply_to_message", () => {
    const f = readAgentFile(".claude/agents/orchestrator.md", ORCH);
    expect(f.tools).toContain("Edit");
    expect(missingInboxTools(f.tools)).toEqual(["check_inbox", "reply_to_message"]);
  });

  it("no tools line, a server-wide entry or the exact tools allow them", () => {
    expect(missingInboxTools([])).toEqual([]);
    expect(missingInboxTools(["Read", "mcp__commander"])).toEqual([]);
    expect(missingInboxTools(["Read", "mcp__commander__*"])).toEqual([]);
    expect(missingInboxTools(["Read", "mcp__commander__check_inbox", "mcp__commander__reply_to_message"])).toEqual([]);
    expect(missingInboxTools(["Read", "mcp__commander__check_inbox"])).toEqual(["reply_to_message"]);
    expect(missingInboxTools(["Read", "mcp__other__check_inbox"])).toEqual(["check_inbox", "reply_to_message"]);
  });

  const agent = (generation = 2): AgentIdentity => ({ agentId: "ag_0000000000000001", projectId: "prj_1", name: "orch", origin: "native", source: "lane1", session: "orch", host: { kind: "docker", container: "lane1" }, binding: { generation, state: "active", account: ".claude", nativeSessionId: null } }) as unknown as AgentIdentity;

  it("reads once, reuses the reading, and reads again for a new runtime generation", async () => {
    let reads = 0;
    let clock = 0;
    const ta = new ToolAccess({
      probe: async () => (reads++, { argv: ["--resume", "abc", "--agent", "orchestrator"], startedAt: "2026-12-02T09:22:46.000Z" }),
      definitions: async () => [{ name: "orchestrator", path: ".claude/agents/orchestrator.md", tools: readAgentFile("o.md", ORCH).tools }],
      now: () => clock,
    });
    expect(ta.peek(agent())).toBeNull(); // nothing known yet: a reading starts in the background
    const b = await ta.check(agent());
    expect(b).toMatchObject({ agent: "orchestrator", definition: ".claude/agents/orchestrator.md", missing: ["check_inbox", "reply_to_message"] });
    expect(ta.peek(agent())).toEqual(b);
    expect(reads).toBe(1);
    expect(toolBlockText("orch", b!)).toMatch(/orch cannot read its inbox: it runs as agent "orchestrator".*Add mcp__commander__check_inbox, mcp__commander__reply_to_message to that line.*then restart orch/);
    await ta.check(agent(3));
    expect(reads).toBe(2);
    clock += 11 * 60_000;
    await ta.check(agent(3));
    expect(reads).toBe(3);
  });

  it("an unreadable session or a session without --agent is never reported as blocked", async () => {
    const unreadable = new ToolAccess({ probe: async () => null, definitions: async () => [{ name: "orchestrator", path: "o.md", tools: ["Read"] }] });
    expect(await unreadable.check(agent())).toBeNull();
    const plain = new ToolAccess({ probe: async () => ({ argv: ["--resume", "abc"], startedAt: null }), definitions: async () => [{ name: "orchestrator", path: "o.md", tools: ["Read"] }] });
    expect(await plain.check(agent())).toBeNull();
    const unknownDef = new ToolAccess({ probe: async () => ({ argv: ["--agent", "nobody"], startedAt: null }), definitions: async () => [{ name: "orchestrator", path: "o.md", tools: ["Read"] }] });
    expect(await unknownDef.check(agent())).toBeNull();
  });
});

describe("the reason shown with the message and as an incident", () => {
  let root: string | null = null;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = null;
  });

  it("a woken message to a blocked session says why it is not read", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "toolaccess-"));
    const store = await CommanderStore.open(root, { filesystemPolicy: "warn" } as never);
    try {
      const journal = await CommsJournal.open(store.files);
      const agents = await AgentRegistry.load(store.files);
      const orch = await agents.observe({ projectId: "prj_1", name: "orch", origin: "native", source: "lane1", session: "orch", host: { kind: "docker", container: "lane1" }, nativeSessionId: "11111111-1111-4111-8111-111111111111", account: ".claude" });
      await agents.setState(orch.agentId, "active", "test");
      let box = "";
      const lines = () => ["", "─".repeat(40), `❯ ${box}`, "─".repeat(40), "  ? for shortcuts"];
      const term: WakeTransport = {
        observe: async () => ({ command: "claude", lines: lines() }),
        paste: async (_a, t) => void (box = t),
        enter: async () => void (box = ""),
      };
      const block = { agent: "orchestrator", definition: ".claude/agents/orchestrator.md", tools: ["Read"], missing: ["check_inbox", "reply_to_message"], observedAt: new Date().toISOString() };
      const d = new Dispatcher({ journal, agents, transport: term, policy: { paused: () => false, projectStatus: async () => "active", control: () => "none" }, canReceive: () => true, inboxBlocked: (a) => toolBlockText(a.name, block), sleep: async () => {} });
      const m = await d.submit({ projectId: "prj_1", from: { kind: "advisor", id: "mcp:c", name: "ChatGPT" }, to: "orch", text: "status?", idempotencyKey: "blocked-0001" });
      await d.kick(orch.agentId);
      expect(d.get(m.message.id)!.lastWake?.result).toBe("submitted");
      expect(box).toBe("");
      expect(WAKE_TEXT).toMatch(/check_inbox/);
      expect(d.view(d.get(m.message.id)!).waitReason).toMatch(/^woken, but orch cannot read its inbox: it runs as agent "orchestrator"/);
    } finally {
      await store.close();
    }
  });

  it("the incident names the definition and the flag, and the owner decides", () => {
    const base: AgentObs = { key: "lane1/orch", agentId: "ag_1", name: "orch", binding: "active", presence: "running", pane: "claude-idle", paneReason: "", paneSource: "", paneConfidence: "inferred", paneSince: null, paneAt: null, lines: null, unread: 1, openRequests: 0 };
    const block = { agent: "orchestrator", definition: ".claude/agents/orchestrator.md", tools: ["Read", "Edit"], missing: ["check_inbox", "reply_to_message"], observedAt: "2026-12-02T09:00:00.000Z" };
    const r = ruleInboxToolsHidden({ projectId: "prj_1", now: Date.parse("2026-12-02T09:00:30Z"), agents: [{ ...base, inboxBlock: block }, { ...base, key: "lane1/tl", agentId: "ag_2", name: "tl", inboxBlock: null }, { ...base, key: "lane1/x", agentId: "ag_3", name: "x" }], messages: [], lane: null, tlActivityAt: null, github: null } as never);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ subject: "agent:ag_1", responsibleActor: "owner", allowedNextAction: "owner_decision", state: "orchestrator|check_inbox,reply_to_message" });
    expect(r.findings[0]!.title).toMatch(/orch cannot read its inbox/);
    expect(r.findings[0]!.evidence.map((e) => e.value)).toEqual(["--agent orchestrator", "tools: Read, Edit"]);
    expect(r.clear.map((c) => c.subject)).toEqual(["agent:ag_2"]);
  });
});
