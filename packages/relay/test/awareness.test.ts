import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ActorRef, type ProjectId, type SessionId } from "@aicommander/contracts";
import { CommanderStore } from "@aicommander/filestore";
import { ACTORS, type AdapterStatus, type Advisor, type AdvisorRequest, type ConversationTurn, type Orchestrator, type OrchestratorRequest, Relay, type RoleAssignment, SwitchingAdvisor, SwitchingOrchestrator } from "../src/index";

const owner: ActorRef = { kind: "owner", id: "owner-1", displayName: "Owner" };
const caps = { sendMessage: "supported", streamEvents: "supported", resume: "supported", cancel: "supported" } as const;
const ready = (runtime: string): AdapterStatus => ({ runtime, state: "ready", model: "m", capabilities: caps });

let root: string;
let store: CommanderStore;
let projectId: ProjectId;
let sessionId: SessionId;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aic-aware-"));
  store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" });
  projectId = (await store.createProject({ name: "Aware", slug: "aware" }, owner)).id;
  sessionId = (await store.openSession(projectId, { title: "Chat", participants: [owner, ACTORS.advisor, ACTORS.orchestrator] }, owner)).id;
});
afterEach(async () => {
  await store.close();
  await rm(root, { recursive: true, force: true });
});

describe("Change awareness and memory hand-over", () => {
  it("tells the advisor and the log when its model changed, and briefs a new orchestrator from the durable log", async () => {
    const choice: Record<string, RoleAssignment> = {};
    const lookup = { assignmentFor: async (role: string) => choice[role] ?? null };
    const seenHistory: ConversationTurn[][] = [];
    const prompts: { runtime: string; prompt: string; resume: string | undefined }[] = [];
    let relay!: Relay;
    const phases: (string | null)[] = [];
    const advisor = (runtime: string): Advisor => ({
      runtime,
      status: () => ready(runtime),
      async respond(req: AdvisorRequest) {
        seenHistory.push(req.history.map((t) => ({ ...t })));
        phases.push(relay.activeRole(sessionId));
        const heard = await req.askOrchestrator("what changed?");
        phases.push(relay.activeRole(sessionId));
        return { ok: true, text: `answer ${seenHistory.length}: ${heard}`, orchestratorCalls: 1 };
      },
    });
    const orchestrator = (runtime: string): Orchestrator => ({
      runtime,
      status: () => ready(runtime),
      async run(req: OrchestratorRequest) {
        phases.push(relay.activeRole(sessionId));
        prompts.push({ runtime, prompt: req.prompt, resume: req.resumeNativeSessionId });
        return { ok: true, text: `${runtime} done`, nativeSessionId: `${runtime}-native`, toolUses: [] };
      },
    });
    const adv = new SwitchingAdvisor(lookup, { providerId: "claude-code", model: null }, () => advisor("claude-advisor"));
    const orch = new SwitchingOrchestrator(lookup, { providerId: "claude-code", model: null }, (a) => orchestrator(a.providerId === "anthropic-api" ? "claude-sdk" : "claude-code"));
    relay = new Relay(store, adv, orch);

    await relay.submit(projectId, sessionId, owner, "first");
    expect(phases).toEqual(["advisor", "orchestrator", "advisor"]);
    expect(relay.activeRole(sessionId)).toBeNull();
    // First hop, no earlier history: no brief, no note.
    expect(prompts[0]).toEqual({ runtime: "claude-code", prompt: "what changed?", resume: undefined });

    // Same runtimes: no note, orchestrator resumes its native session.
    await relay.submit(projectId, sessionId, owner, "second");
    expect(seenHistory[1]!.at(-1)!.text).toBe("second");
    expect(prompts[1]).toEqual({ runtime: "claude-code", prompt: "what changed?", resume: "claude-code-native" });

    // The owner changes the advisor's model and moves the orchestrator to another provider.
    choice.advisor = { providerId: "claude-code", model: "claude-sonnet-5-5" };
    choice.orchestrator = { providerId: "anthropic-api", model: null };
    await relay.submit(projectId, sessionId, owner, "third");
    expect(seenHistory[2]!.at(-1)!.text).toMatch(/^\[Commander note: you now run on claude-code\/claude-sonnet-5-5; earlier answers in this conversation came from claude-code\/default\./);
    expect(seenHistory[2]!.at(-1)!.text).toMatch(/third$/);
    const brief = prompts[2]!;
    expect(brief.runtime).toBe("claude-sdk");
    expect(brief.resume).toBeUndefined();
    expect(brief.prompt).toContain("[Commander context: you are starting a new session");
    expect(brief.prompt).toContain("You now run on anthropic-api/default; earlier orchestrator work in this session ran on claude-code/default.");
    expect(brief.prompt).toContain("- Owner: first");
    expect(brief.prompt).toContain("- Orchestrator: claude-code done");
    expect(brief.prompt).toMatch(/what changed\?$/);

    const msgs = await store.listMessages(projectId, sessionId);
    // What was dispatched is exactly what was stored.
    const lastInstruction = msgs.filter((m) => m.kind === "instruction").at(-1)!;
    expect(lastInstruction.content).toEqual({ type: "text", text: brief.prompt });
    expect(lastInstruction.resourceRefs).toEqual([{ system: "runtime.orchestrator", id: "anthropic-api/default" }]);
    const notices = msgs.filter((m) => m.kind === "system").map((m) => (m.content.type === "text" ? m.content.text : ""));
    expect(notices).toEqual(["The advisor now runs on claude-code/claude-sonnet-5-5 (it was claude-code/default)."]);
    expect(msgs.filter((m) => m.sender.id === ACTORS.advisor.id && m.kind === "chat").at(-1)!.resourceRefs).toEqual([{ system: "runtime.advisor", id: "claude-code/claude-sonnet-5-5" }]);

    // Back on the orchestrator's earlier provider: it resumes its own session, with a one-line note.
    choice.orchestrator = { providerId: "claude-code", model: null };
    await relay.submit(projectId, sessionId, owner, "fourth");
    expect(prompts[3]).toEqual({ runtime: "claude-code", resume: "claude-code-native", prompt: "[Commander note: You now run on claude-code/default; earlier orchestrator work in this session ran on anthropic-api/default.]\n\nwhat changed?" });
    expect(seenHistory[3]!.at(-1)!.text).toBe("fourth");
  });
});
