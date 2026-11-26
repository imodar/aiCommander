import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ActorRef, newId, type ProjectId, type SessionId } from "@aicommander/contracts";
import { CommanderStore } from "@aicommander/filestore";
import { ACTORS, type AdapterStatus, type Advisor, type AdvisorRequest, type Orchestrator, type OrchestratorRequest, type OrchestratorResult, Relay, RelayBusyError } from "../src/index";

const owner: ActorRef = { kind: "owner", id: "owner-1", displayName: "Owner" };
const caps = { sendMessage: "supported", streamEvents: "supported", resume: "supported", cancel: "supported" } as const;
const ready = (runtime: string): AdapterStatus => ({ runtime, state: "ready", model: "m", capabilities: caps });
const missing = (runtime: string): AdapterStatus => ({ runtime, state: "not_configured", reason: "missing KEY", capabilities: caps });

/** Advisor that asks the orchestrator each scripted question, then answers with what it heard. */
class ScriptedAdvisor implements Advisor {
  readonly runtime = "openai";
  requests: AdvisorRequest[] = [];
  constructor(
    private readonly questions: string[],
    private readonly st: AdapterStatus = ready("openai"),
  ) {}
  status() {
    return this.st;
  }
  async respond(req: AdvisorRequest) {
    this.requests.push(req);
    const heard: string[] = [];
    for (const q of this.questions) heard.push(await req.askOrchestrator(q));
    return { ok: true, text: `Advisor summary: ${heard.join(" | ") || "no consultation"}`, orchestratorCalls: this.questions.length };
  }
}

class FakeOrchestrator implements Orchestrator {
  readonly runtime = "claude-code";
  runs: OrchestratorRequest[] = [];
  constructor(
    private readonly reply: (n: number) => Partial<OrchestratorResult> = () => ({}),
    private readonly st: AdapterStatus = ready("claude-code"),
  ) {}
  status() {
    return this.st;
  }
  async run(req: OrchestratorRequest): Promise<OrchestratorResult> {
    this.runs.push(req);
    return { ok: true, text: `claude answer ${this.runs.length}`, nativeSessionId: "native-A", toolUses: ["Read"], numTurns: 1, ...this.reply(this.runs.length) };
  }
}

let root: string;
let store: CommanderStore;
let projectId: ProjectId;
let sessionId: SessionId;

const open = () => CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" });

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aic-relay-store-"));
  store = await open();
  projectId = (await store.createProject({ name: "Relay test", slug: "relay-test" }, owner)).id;
  sessionId = (await store.openSession(projectId, { title: "Advisor chat", participants: [owner, ACTORS.advisor, ACTORS.orchestrator] }, owner)).id;
});
afterEach(async () => {
  await store.close();
  await rm(root, { recursive: true, force: true });
});

const summary = async () =>
  (await store.listMessages(projectId, sessionId)).map((m) => ({ from: m.sender.id, kind: m.kind, state: m.deliveryState, text: m.content.type === "text" ? m.content.text : "", cor: m.correlationId }));

describe("Relay", () => {
  it("records owner -> advisor -> Claude -> advisor -> owner under one correlation id, durably", async () => {
    const advisor = new ScriptedAdvisor(["what packages exist?"]);
    const orch = new FakeOrchestrator();
    const relay = new Relay(store, advisor, orch);

    const out = await relay.submit(projectId, sessionId, owner, "Ask Claude what is in the repo.");
    expect(out.status).toBe("answered");

    const msgs = await summary();
    expect(msgs.map(({ from, kind, state }) => [from, kind, state])).toEqual([
      ["owner-1", "chat", "delivered"],
      ["openai:advisor", "instruction", "delivered"],
      ["claude-code:orchestrator", "chat", "persisted"],
      ["openai:advisor", "chat", "persisted"],
    ]);
    expect(new Set(msgs.map((m) => m.cor)).size).toBe(1);
    expect(msgs[3]!.text).toBe("Advisor summary: claude answer 1");
    expect(advisor.requests[0]!.history).toEqual([{ role: "user", text: "Ask Claude what is in the repo." }]);

    // Native Claude session bound to the platform session, then resumed on the next request.
    expect((await store.getSession(projectId, sessionId))!.runtimeBindings).toMatchObject([{ runtime: "claude-code", nativeSessionId: "native-A", state: "active" }]);
    await relay.submit(projectId, sessionId, owner, "Follow up.");
    expect(orch.runs.map((r) => r.resumeNativeSessionId)).toEqual([undefined, "native-A"]);
    expect(advisor.requests[1]!.history.map((t) => t.role)).toEqual(["user", "assistant", "user"]);

    // History survives a full restart of the store (browser close / server restart).
    const before = await summary();
    await store.close();
    store = await open();
    expect(await summary()).toEqual(before);
  });

  it("blocks with a visible notice when the advisor is not configured, and contacts no one", async () => {
    const orch = new FakeOrchestrator();
    const out = await new Relay(store, new ScriptedAdvisor(["q"], missing("openai")), orch).submit(projectId, sessionId, owner, "hello");
    expect(out.status).toBe("blocked");
    expect(orch.runs).toHaveLength(0);
    expect((await summary()).map(({ from, kind, state }) => [from, kind, state])).toEqual([
      ["owner-1", "chat", "failed"],
      ["service:relay", "system", "persisted"],
    ]);
    expect((await summary())[1]!.text).toMatch(/Advisor is not connected \(missing KEY\)/);
  });

  it("tells the advisor when Claude is not configured instead of pretending", async () => {
    const orch = new FakeOrchestrator(undefined, missing("claude-code"));
    const out = await new Relay(store, new ScriptedAdvisor(["q"]), orch).submit(projectId, sessionId, owner, "hello");
    expect(out.status).toBe("answered");
    expect(orch.runs).toHaveLength(0);
    const msgs = await summary();
    expect(msgs[1]).toMatchObject({ kind: "instruction", state: "failed" });
    expect(msgs.at(-1)!.text).toMatch(/Claude orchestrator is not connected/);
  });

  it("records orchestrator failures and passes them to the advisor", async () => {
    const orch = new FakeOrchestrator(() => ({ ok: false, text: "", error: "Claude run failed: 529 overloaded" }));
    await new Relay(store, new ScriptedAdvisor(["q"]), orch).submit(projectId, sessionId, owner, "hello");
    const msgs = await summary();
    expect(msgs[1]).toMatchObject({ kind: "instruction", state: "failed" });
    expect(msgs.at(-1)!.text).toMatch(/failed: Claude run failed: 529 overloaded/);
  });

  it("an orchestrator adapter that throws fails the hop and its operation, never leaving them pending", async () => {
    const orch = new FakeOrchestrator(() => {
      throw new Error("could not create config dir");
    });
    const out = await new Relay(store, new ScriptedAdvisor(["q"]), orch).submit(projectId, sessionId, owner, "hello");
    expect(out.status).toBe("answered");
    const msgs = await summary();
    expect(msgs[1]).toMatchObject({ kind: "instruction", state: "failed" });
    expect(msgs.at(-1)!.text).toMatch(/orchestrator failed: could not create config dir/);
    expect(await store.unresolvedOperations(projectId)).toEqual([]);
  });

  it("keeps messages but dispatches nothing while the project is paused", async () => {
    await store.updateProject(projectId, { status: "paused" }, owner);
    const orch = new FakeOrchestrator();
    const advisor = new ScriptedAdvisor(["q"]);
    const out = await new Relay(store, advisor, orch).submit(projectId, sessionId, owner, "hello");
    expect(out.status).toBe("blocked");
    expect(advisor.requests).toHaveLength(0);
    expect((await summary())[0]).toMatchObject({ from: "owner-1", state: "failed" });
  });

  it("re-checks the session before dispatching to the orchestrator", async () => {
    const orch = new FakeOrchestrator();
    const pausing: Advisor = {
      runtime: "openai",
      status: () => ready("openai"),
      respond: async (req) => {
        await store.setSessionStatus(projectId, sessionId, "paused", owner);
        return { ok: true, text: await req.askOrchestrator("q"), orchestratorCalls: 1 };
      },
    };
    await new Relay(store, pausing, orch).submit(projectId, sessionId, owner, "hello");
    expect(orch.runs).toHaveLength(0);
    const msgs = await summary();
    expect(msgs[1]).toMatchObject({ kind: "instruction", state: "failed" });
    expect(msgs.at(-1)!.text).toMatch(/Session is paused/);
  });

  it("authorizes dispatch atomically: a pause committed during the binding lookup stops the hop", async () => {
    const orch = new FakeOrchestrator();
    let pauseNext = false;
    const racing = new Proxy(store, {
      get(t, prop, r) {
        const v = Reflect.get(t, prop, r);
        if (prop !== "getSession") return typeof v === "function" ? v.bind(t) : v;
        return async (...a: Parameters<CommanderStore["getSession"]>) => {
          const res = await t.getSession(...a);
          if (pauseNext) {
            pauseNext = false;
            await t.setSessionStatus(projectId, sessionId, "paused", owner);
          }
          return res;
        };
      },
    });
    const advisor: Advisor = { runtime: "openai", status: () => ready("openai"), respond: async (req) => ((pauseNext = true), { ok: true, text: await req.askOrchestrator("q"), orchestratorCalls: 1 }) };
    await new Relay(racing, advisor, orch).submit(projectId, sessionId, owner, "hello");
    expect(orch.runs).toHaveLength(0);
    expect((await summary())[1]).toMatchObject({ kind: "instruction", state: "failed" });
  });

  it("checks each advisor turn from one locked snapshot of project and session (issue 7)", async () => {
    const answers: Array<string | null> = [];
    // Reading project and session separately would let a pause committed between the two reads
    // through. The turn check must not depend on those separate reads at all.
    let reads = 0;
    const counting = new Proxy(store, {
      get(t, prop, r) {
        const v = Reflect.get(t, prop, r);
        if (prop === "getProject" || prop === "getSession") reads++;
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const advisor: Advisor = {
      runtime: "openai",
      status: () => ready("openai"),
      respond: async (req) => {
        const before = reads;
        answers.push(await req.mayContinue!());
        expect(reads).toBe(before);
        await store.updateProject(projectId, { status: "paused" }, owner);
        answers.push(await req.mayContinue!());
        return { ok: false, text: "", error: answers[1] ?? "?", orchestratorCalls: 0 };
      },
    };
    await new Relay(counting, advisor, new FakeOrchestrator()).submit(projectId, sessionId, owner, "hello");
    expect(answers[0]).toBeNull();
    expect(answers[1]).toMatch(/Project is paused/);
    expect(await store.dispatchRefusal(projectId, sessionId)).toMatch(/paused/);
    await store.updateProject(projectId, { status: "active" }, owner);
    expect(await store.dispatchRefusal(projectId, sessionId)).toBeNull();
  });

  it("keeps provider output as a late result when the session is archived mid-run", async () => {
    const orch = new FakeOrchestrator();
    const archiving: Orchestrator = { runtime: "claude-code", status: () => ready("claude-code"), run: async (req) => (await store.setSessionStatus(projectId, sessionId, "archived", owner), orch.run(req)) };
    const out = await new Relay(store, new ScriptedAdvisor(["q"]), archiving).submit(projectId, sessionId, owner, "hello");
    expect(out.status).toBe("answered");
    const msgs = await summary();
    expect(msgs.map(({ from, kind }) => [from, kind])).toEqual([
      ["owner-1", "chat"],
      ["openai:advisor", "instruction"],
      ["claude-code:orchestrator", "status"],
      ["openai:advisor", "status"],
    ]);
    expect(msgs[0]!.state).toBe("delivered");
    expect(msgs[1]!.state).toBe("delivered");
  });

  it("dispatches exactly the stored instruction text", async () => {
    const orch = new FakeOrchestrator();
    await new Relay(store, new ScriptedAdvisor(["x".repeat(70_000)]), orch).submit(projectId, sessionId, owner, "hello");
    const stored = (await summary())[1]!.text;
    expect(stored).toMatch(/\[truncated by Commander\]$/);
    expect(orch.runs[0]!.prompt).toBe(stored);
  });

  it("archiving mid-think: the next consultation is refused, the advisor stops, and the owner gets a notice", async () => {
    const orch = new FakeOrchestrator();
    let gateSeen: string | null = "unset";
    const thinking: Advisor = {
      runtime: "openai",
      status: () => ready("openai"),
      respond: async (req) => {
        await store.setSessionStatus(projectId, sessionId, "archived", owner);
        const heard = await req.askOrchestrator("q"); // must not throw
        gateSeen = (await req.mayContinue?.()) ?? null;
        return gateSeen ? { ok: false, text: "", error: gateSeen, orchestratorCalls: 0 } : { ok: true, text: heard, orchestratorCalls: 1 };
      },
    };
    const out = await new Relay(store, thinking, orch).submit(projectId, sessionId, owner, "hello");
    expect(out.status).toBe("failed");
    expect(gateSeen).toMatch(/Session is archived/);
    expect(orch.runs).toHaveLength(0);
    const msgs = await summary();
    expect(msgs[0]).toMatchObject({ kind: "chat", state: "failed" });
    expect(msgs.at(-1)).toMatchObject({ from: "service:relay", kind: "system" });
  });

  it("an advisor that throws never leaves the owner's message dispatched", async () => {
    const boom: Advisor = { runtime: "openai", status: () => ready("openai"), respond: async () => { throw new Error("kaboom"); } };
    const out = await new Relay(store, boom, new FakeOrchestrator()).submit(projectId, sessionId, owner, "hello");
    expect(out.status).toBe("failed");
    expect((await summary())[0]).toMatchObject({ state: "failed" });
  });

  it("rejects a second request while one is running in the same session", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: Advisor = { runtime: "openai", status: () => ready("openai"), respond: async () => (await gate, { ok: true, text: "done", orchestratorCalls: 0 }) };
    const relay = new Relay(store, slow, new FakeOrchestrator());
    const first = relay.submit(projectId, sessionId, owner, "one");
    await expect(relay.submit(projectId, sessionId, owner, "two")).rejects.toBeInstanceOf(RelayBusyError);
    release();
    expect((await first).status).toBe("answered");
  });

  it("does not run a retried message twice", async () => {
    const orch = new FakeOrchestrator();
    const relay = new Relay(store, new ScriptedAdvisor(["q"]), orch);
    const id = newId("message");
    expect((await relay.submit(projectId, sessionId, owner, "same", id)).status).toBe("answered");
    expect((await relay.submit(projectId, sessionId, owner, "same", id)).status).toBe("blocked");
    expect(orch.runs).toHaveLength(1);
  });

  it("marks hops interrupted by a crash as unknown and never re-sends them", async () => {
    const cor = newId("correlation");
    const notSent = await store.appendMessage(projectId, sessionId, { sender: owner, recipients: [ACTORS.advisor], kind: "chat", content: { type: "text", text: "lost before dispatch" }, correlationId: cor });
    const inFlight = await store.appendMessage(projectId, sessionId, { sender: ACTORS.advisor, recipients: [ACTORS.orchestrator], kind: "instruction", content: { type: "text", text: "was running" }, correlationId: cor });
    await store.setDeliveryState(projectId, sessionId, inFlight.message.id, "dispatched", ACTORS.relay);

    const orch = new FakeOrchestrator();
    const advisor = new ScriptedAdvisor(["q"]);
    const changed = await new Relay(store, advisor, orch).reconcile(projectId, sessionId);
    expect(changed.map((m) => [m.id, m.deliveryState])).toEqual([
      [notSent.message.id, "unknown"],
      [inFlight.message.id, "unknown"],
    ]);
    expect(orch.runs).toHaveLength(0);
    expect(advisor.requests).toHaveLength(0);
    const events = await store.readStream(projectId, sessionId, "messages");
    const details = events.flatMap((e) => (e.type === "message.delivery_changed" && e.payload.to === "unknown" ? [e.payload.detail] : []));
    expect(details).toEqual(["interrupted before dispatch; not sent; resend if still needed", "interrupted after dispatch; outcome unknown; not re-sent automatically"]);
  });

  it("refuses writes to a closed session", async () => {
    await store.closeSession(projectId, sessionId, owner);
    await expect(new Relay(store, new ScriptedAdvisor([]), new FakeOrchestrator()).submit(projectId, sessionId, owner, "hello")).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
