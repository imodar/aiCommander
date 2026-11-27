import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ActorRef, type ProjectId, type SessionId } from "@aicommander/contracts";
import { CommanderStore } from "@aicommander/filestore";
import { ACTORS, type AdapterStatus, type Advisor, type AdvisorRequest, type Orchestrator, Relay, type RoleAssignment, SwitchingAdvisor, SwitchingOrchestrator, advisorFor, runtimeNameFor } from "../src/index";

const owner: ActorRef = { kind: "owner", id: "owner-1", displayName: "Owner" };
const caps = { sendMessage: "supported", streamEvents: "supported", resume: "supported", cancel: "supported" } as const;
const ready = (runtime: string): AdapterStatus => ({ runtime, state: "ready", model: "m", capabilities: caps });

/** Advisor that asks once and answers with its own runtime name and what it heard. */
const advisor = (runtime: string, model: string | null): Advisor => ({
  runtime,
  status: () => ready(runtime),
  async respond(req: AdvisorRequest) {
    const heard = await req.askOrchestrator("which runtime?");
    return { ok: true, text: `${runtime}/${model ?? "default"} heard ${heard}`, orchestratorCalls: 1, nativeSessionId: `${runtime}-native` };
  },
});
const orchestrator = (runtime: string): Orchestrator => ({
  runtime,
  status: () => ready(runtime),
  async run() {
    return { ok: true, text: runtime, nativeSessionId: `${runtime}-native`, toolUses: [] };
  },
});

let root: string;
let store: CommanderStore;
let projectId: ProjectId;
let sessionId: SessionId;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aic-switch-"));
  store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" });
  projectId = (await store.createProject({ name: "Switch", slug: "switch" }, owner)).id;
  sessionId = (await store.openSession(projectId, { title: "Chat", participants: [owner, ACTORS.advisor, ACTORS.orchestrator] }, owner)).id;
});
afterEach(async () => {
  await store.close();
  await rm(root, { recursive: true, force: true });
});

describe("Runtime switching", () => {
  it("uses the owner's current choice on the next message, without a restart, and binds each runtime separately", async () => {
    const choice: Record<string, RoleAssignment> = { advisor: { providerId: "codex", model: null } };
    const lookup = { assignmentFor: async (role: string) => choice[role] ?? null };
    const built: string[] = [];
    const adv = new SwitchingAdvisor(lookup, { providerId: "codex", model: null }, (a) => (built.push(`${a.providerId}:${a.model}`), advisor(a.providerId === "claude-code" ? "claude-advisor" : a.providerId, a.model)));
    const orch = new SwitchingOrchestrator(lookup, { providerId: "claude-code", model: null }, (a) => orchestrator(a.providerId));
    const relay = new Relay(store, adv, orch);

    const first = await relay.submit(projectId, sessionId, owner, "one");
    expect(first.status === "answered" && first.answer.content).toMatchObject({ text: "codex/default heard claude-code" });

    choice.advisor = { providerId: "claude-code", model: "claude-opus-5-5" };
    const second = await relay.submit(projectId, sessionId, owner, "two");
    expect(second.status === "answered" && second.answer.content).toMatchObject({ text: "claude-advisor/claude-opus-5-5 heard claude-code" });
    expect(adv.assignment).toEqual({ providerId: "claude-code", model: "claude-opus-5-5" });

    // One adapter per (provider, model), reused.
    await relay.submit(projectId, sessionId, owner, "three");
    expect(built).toEqual(["codex:null", "claude-code:claude-opus-5-5"]);

    const runtimes = (await store.getSession(projectId, sessionId))!.runtimeBindings.map((b) => b.runtime).sort();
    expect(runtimes).toEqual(["claude-advisor", "claude-code", "codex"]);
  });

  it("falls back to the configured default when no choice is stored or the registry is unreadable", async () => {
    const adv = new SwitchingAdvisor({ assignmentFor: async () => { throw new Error("unreadable"); } }, { providerId: "codex", model: null }, (a) => advisor(a.providerId, a.model));
    expect((await adv.resolve()).runtime).toBe("codex");
  });

  it("refuses a provider that cannot fill the role, plainly", async () => {
    expect(advisorFor({ providerId: "glm", model: null })).toMatch(/cannot be the advisor/);
    const adv = new SwitchingAdvisor({ assignmentFor: async () => ({ providerId: "glm", model: null }) }, { providerId: "codex", model: null });
    const out = await new Relay(store, adv, orchestrator("claude-code")).submit(projectId, sessionId, owner, "x");
    expect(out).toMatchObject({ status: "blocked", reason: expect.stringMatching(/cannot be the advisor/) });
  });

  it("runs under the chosen account: its env reaches the adapter, its sessions are kept apart, and an unusable account is reported", async () => {
    const choice: Record<string, RoleAssignment> = { advisor: { providerId: "codex", model: null, accountId: "acc_0123456789abcdef" } };
    let envError = false;
    const lookup = {
      assignmentFor: async (role: string) => choice[role] ?? null,
      envFor: async () => {
        if (envError) throw new Error("account not found");
        return { CODEX_HOME: "/profiles/a" };
      },
      mcpConfigFor: async () => ({ mcpServers: {} }),
    };
    const extrasSeen: unknown[] = [];
    const adv = new SwitchingAdvisor(lookup, { providerId: "codex", model: null }, (a, x) => (extrasSeen.push(x.env), advisor(runtimeNameFor("codex", a.accountId), a.model)));
    const orch = new SwitchingOrchestrator(lookup, { providerId: "claude-code", model: null }, (a) => orchestrator(a.providerId));
    const relay = new Relay(store, adv, orch);
    await relay.submit(projectId, sessionId, owner, "one");
    expect(extrasSeen.at(-1)).toEqual({ CODEX_HOME: "/profiles/a" });
    expect((await store.getSession(projectId, sessionId))!.runtimeBindings.map((b) => b.runtime)).toContain("codex-acc-0123456789abcdef");
    expect((await adv.choose()).label).toBe("codex/default@acc_0123456789abcdef");
    expect(adv.defaultAssignment).toEqual({ providerId: "codex", model: null });

    envError = true;
    const r = await relay.submit(projectId, sessionId, owner, "two");
    expect(r.status === "blocked" && r.reason).toMatch(/the account chosen for the advisor cannot be used \(account not found\)/);
  });

  it("names account runtimes within the binding format", () => {
    expect(runtimeNameFor("claude-code", null)).toBe("claude-code");
    expect(runtimeNameFor("claude-code", "system-claude")).toBe("claude-code");
    expect(runtimeNameFor("claude-advisor", "acc_0123456789abcdef")).toMatch(/^[a-z][a-z0-9-]{0,39}$/);
  });
});

