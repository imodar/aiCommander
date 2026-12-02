import { describe, expect, it } from "vitest";
import type { MessageView } from "../src/comms/dispatcher";
import { commHealth } from "../src/comms/health";
import type { AgentIdentity } from "../src/comms/identity";

const tl = { agentId: "ag_00000000000000t1", projectId: "prj_1", name: "tl", source: "lane1", session: "tl", binding: { generation: 2 } } as unknown as AgentIdentity;
const msg = (over: Partial<MessageView>): MessageView => ({ id: "cm_1", projectId: "prj_1", from: { kind: "agent", id: "ag_orch", name: "orch" }, authority: "peer-request", to: { agentId: tl.agentId, name: "tl" }, kind: "request", status: "woken", submittedAt: "2026-12-02T12:00:54.000Z", replies: [], wakes: 0, priority: "normal", correlationId: "cm_1", acks: { transport: "2026-12-02T12:00:54.000Z", agent: null, execution: null, completion: null }, notices: 0, ...over });
const base = { agent: tl, connected: true, block: null, maxWakes: 3 };

describe("communication health: verified only by the current runtime's own call", () => {
  it("tl's case: started 09:22, last call from an earlier runtime, woken 3 times since, never read: broken, with the restart named", () => {
    const h = commHealth({ ...base, runtimeStartedAt: "2026-12-02T06:22:46.000Z", lastCallAt: Date.parse("2026-12-02T05:00:00Z"), messages: [msg({ wakes: 3, lastWake: { at: "2026-12-02T12:06:00.000Z", result: "submitted", generation: 2 } as never })] });
    expect(h.state).toBe("broken");
    expect(h.reason).toMatch(/woken 3 times and never read its inbox since this runtime started at 2026-12-02T06:22:46/);
    expect(h.reason).toMatch(/restart it to load the commander tools/);
    expect(h).toMatchObject({ unread: 1, oldestUnreadAt: "2026-12-02T12:00:54.000Z" });
  });

  it("a call from this runtime after it started is the only 'verified'", () => {
    expect(commHealth({ ...base, runtimeStartedAt: "2026-12-02T09:00:00.000Z", lastCallAt: Date.parse("2026-12-02T09:05:00Z"), messages: [] }).state).toBe("verified");
    const old = commHealth({ ...base, runtimeStartedAt: "2026-12-02T09:00:00.000Z", lastCallAt: Date.parse("2026-12-02T08:00:00Z"), messages: [] });
    expect(old.state).toBe("unverified");
    expect(old.reason).toMatch(/no channel call from this runtime since it started.*from an earlier runtime/);
    expect(commHealth({ ...base, runtimeStartedAt: null, lastCallAt: null, messages: [] }).state).toBe("unverified");
  });

  it("a definition that hides the inbox tools is broken with the exact tools; no membership is not connected", () => {
    const block = { agent: "team-lead", definition: ".claude/agents/team-lead.md", tools: ["Read"], missing: ["check_inbox", "reply_to_message"], observedAt: "x" };
    const h = commHealth({ ...base, block, runtimeStartedAt: null, lastCallAt: null, messages: [] });
    expect(h).toMatchObject({ state: "broken", missingTools: ["mcp__commander__check_inbox", "mcp__commander__reply_to_message"] });
    expect(commHealth({ ...base, connected: false, runtimeStartedAt: null, lastCallAt: null, messages: [] }).state).toBe("not_connected");
  });

  it("wakes before this runtime started do not count against it", () => {
    const h = commHealth({ ...base, runtimeStartedAt: "2026-12-02T13:00:00.000Z", lastCallAt: null, messages: [msg({ wakes: 3, lastWake: { at: "2026-12-02T12:06:00.000Z", result: "submitted", generation: 2 } as never })] });
    expect(h.state).toBe("unverified");
  });
});
