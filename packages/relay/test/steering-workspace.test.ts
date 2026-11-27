import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ActorRef, type ProjectId, type SessionId } from "@aicommander/contracts";
import { CommanderStore } from "@aicommander/filestore";
import { ACTORS, type AdapterStatus, type Advisor, type AdvisorRequest, type Orchestrator, type OrchestratorRequest, Relay, type RunWorkspace } from "../src/index";

const owner: ActorRef = { kind: "owner", id: "owner-1", displayName: "Owner" };
const caps = { sendMessage: "supported", streamEvents: "supported", resume: "supported", cancel: "supported" } as const;
const ready = (runtime: string): AdapterStatus => ({ runtime, state: "ready", model: "m", capabilities: caps });

let root: string;
let store: CommanderStore;
let projectId: ProjectId;
let sessionId: SessionId;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aic-steer-"));
  store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" });
  projectId = (await store.createProject({ name: "Steer", slug: "steer" }, owner)).id;
  sessionId = (await store.openSession(projectId, { title: "Chat", participants: [owner, ACTORS.advisor, ACTORS.orchestrator] }, owner)).id;
});
afterEach(async () => {
  await store.close();
  await rm(root, { recursive: true, force: true });
});

function parties(opts: { notes?: string[]; native?: boolean } = {}) {
  const advisorSaw: string[] = [];
  const runs: OrchestratorRequest[] = [];
  const advisor: Advisor = {
    runtime: "adv",
    status: () => ready("adv"),
    async respond(req: AdvisorRequest) {
      advisorSaw.push(req.history.at(-1)!.text);
      const heard = await req.askOrchestrator("look at the code");
      return { ok: true, text: `heard: ${heard}`, orchestratorCalls: 1, ...(opts.native === false ? {} : { nativeSessionId: "adv-native" }), ...(opts.notes ? { memoryNotes: opts.notes } : {}) };
    },
  };
  const orchestrator: Orchestrator = {
    runtime: "claude-code",
    status: () => ready("claude-code"),
    async run(req: OrchestratorRequest) {
      runs.push(req);
      return { ok: true, text: "done", nativeSessionId: "orch-native", toolUses: [] };
    },
  };
  return { advisor, orchestrator, advisorSaw, runs };
}

const texts = async (kind: string) => (await store.listMessages(projectId, sessionId)).filter((m) => m.kind === kind).map((m) => (m.content.type === "text" ? m.content.text : ""));

describe("Relay: project steering", () => {
  it("gives the shared steering files to both agents once, and again only after they change", async () => {
    let steering = { text: "[Project steering]\nDeploy on Fridays only.\n[End]\n\n", fingerprint: "fp1" };
    const p = parties();
    const relay = new Relay(store, p.advisor, p.orchestrator, { steering: { contextFor: async () => steering, remember: async () => true } });

    await relay.submit(projectId, sessionId, owner, "first");
    expect(p.advisorSaw[0]).toBe(`${steering.text}first`);
    expect(p.runs[0]!.prompt.startsWith(steering.text)).toBe(true);
    expect(p.runs[0]!.prompt.endsWith("look at the code")).toBe(true);

    // Same files, same native sessions: nothing is repeated.
    await relay.submit(projectId, sessionId, owner, "second");
    expect(p.advisorSaw[1]).toBe("second");
    expect(p.runs[1]!.prompt).toBe("look at the code");
    expect(p.runs[1]!.resumeNativeSessionId).toBe("orch-native");

    // The owner edited a steering file: both get the new text.
    steering = { text: "[Project steering]\nDeploy any day.\n[End]\n\n", fingerprint: "fp2" };
    await relay.submit(projectId, sessionId, owner, "third");
    expect(p.advisorSaw[2]).toBe(`${steering.text}third`);
    expect(p.runs[2]!.prompt.startsWith(steering.text)).toBe(true);
    expect(p.runs[2]!.resumeNativeSessionId).toBe("orch-native");

    // What is stored is exactly what was sent.
    expect((await texts("instruction"))[2]).toBe(p.runs[2]!.prompt);
  });

  it("keeps what the advisor asked to remember in the project memory and says so in the session", async () => {
    const kept: string[] = [];
    const p = parties({ notes: ["The owner deploys from the release branch.", "duplicate"] });
    const relay = new Relay(store, p.advisor, p.orchestrator, {
      steering: {
        contextFor: async () => ({ text: "", fingerprint: null }),
        remember: async (_p, note) => {
          if (note === "duplicate") return false;
          kept.push(note);
          return true;
        },
      },
    });
    const out = await relay.submit(projectId, sessionId, owner, "remember how I deploy");
    expect(out.status).toBe("answered");
    expect(kept).toEqual(["The owner deploys from the release branch."]);
    expect((await texts("system")).some((t) => t === "Saved to project memory: The owner deploys from the release branch.")).toBe(true);
  });

  it("a steering store that fails never blocks the conversation", async () => {
    const p = parties({ notes: ["x"] });
    const relay = new Relay(store, p.advisor, p.orchestrator, {
      steering: {
        contextFor: async () => {
          throw new Error("disk");
        },
        remember: async () => {
          throw new Error("disk");
        },
      },
    });
    expect((await relay.submit(projectId, sessionId, owner, "hello")).status).toBe("answered");
    expect(p.advisorSaw[0]).toBe("hello");
  });
});

describe("Relay: project work location", () => {
  const local = (p: string, access: "read" | "write" = "read"): { workspace: RunWorkspace; key: string } => ({ workspace: { kind: "local", path: p, access, allowedCommands: [] }, key: `local-${p.length}-${access}` });

  it("runs the orchestrator in the project's own location and does not resume a session made elsewhere", async () => {
    let place: { workspace: RunWorkspace; key: string } | null = local("/srv/a");
    const p = parties();
    const relay = new Relay(store, p.advisor, p.orchestrator, { workspaceFor: async () => place });

    await relay.submit(projectId, sessionId, owner, "one");
    expect(p.runs[0]!.workspace).toEqual(place.workspace);
    expect(p.runs[0]!.resumeNativeSessionId).toBeUndefined();

    await relay.submit(projectId, sessionId, owner, "two");
    expect(p.runs[1]!.resumeNativeSessionId).toBe("orch-native");

    // The owner pointed the project at its server: a fresh session there, briefed from the log.
    place = { workspace: { kind: "ssh", destination: "deploy@app-1", path: "/srv/app", access: "read", allowedCommands: [] }, key: "ssh-1-read" };
    await relay.submit(projectId, sessionId, owner, "three");
    expect(p.runs[2]!.workspace).toEqual(place.workspace);
    expect(p.runs[2]!.resumeNativeSessionId).toBeUndefined();
    expect(p.runs[2]!.prompt).toContain("The project's work location changed");
    expect(p.runs[2]!.prompt).toContain("- Owner: one");

    // Switching the same place to work mode is also a new session: it started under other terms.
    place = { ...place, workspace: { ...place.workspace, access: "write" }, key: "ssh-1-write" };
    await relay.submit(projectId, sessionId, owner, "four");
    expect(p.runs[3]!.resumeNativeSessionId).toBeUndefined();
    expect(p.runs[3]!.workspace!.access).toBe("write");
  });

  it("a location that cannot be used fails the request and never falls back to another folder", async () => {
    const p = parties();
    const relay = new Relay(store, p.advisor, p.orchestrator, {
      workspaceFor: async () => {
        throw new Error("this project's work folder cannot be used: the folder does not exist on this machine");
      },
    });
    const out = await relay.submit(projectId, sessionId, owner, "one");
    expect(out.status).toBe("answered");
    expect(p.runs).toHaveLength(0);
    const instruction = (await store.listMessages(projectId, sessionId)).find((m) => m.kind === "instruction")!;
    expect(instruction.deliveryState).toBe("failed");
    expect(out.status === "answered" && out.answer.content.type === "text" ? out.answer.content.text : "").toContain("work location cannot be used");
  });

  it("without a project location the adapter's default applies", async () => {
    const p = parties();
    const relay = new Relay(store, p.advisor, p.orchestrator, { workspaceFor: async () => null });
    await relay.submit(projectId, sessionId, owner, "one");
    await relay.submit(projectId, sessionId, owner, "two");
    expect(p.runs[0]!.workspace).toBeUndefined();
    expect(p.runs[1]!.resumeNativeSessionId).toBe("orch-native");
  });

  it("continues the project's existing orchestrator session, says so once, and tells that session who is asking (issue 19)", async () => {
    const SID = "0f3c1a2b-1111-4222-8333-444455556666";
    const place: { workspace: RunWorkspace; key: string } = { workspace: { kind: "local", path: "/srv/a", access: "read", allowedCommands: [], existingSession: { sessionId: SID } }, key: "local-existing-read" };
    const runs: OrchestratorRequest[] = [];
    const p = parties();
    const orchestrator: Orchestrator = {
      runtime: "claude-code",
      status: () => ready("claude-code"),
      async run(req: OrchestratorRequest) {
        runs.push(req);
        // What the CLI adapter reports: the existing session answered, unless Commander resumed its own binding.
        return { ok: true, text: "done", nativeSessionId: SID, toolUses: [], ...(req.resumeNativeSessionId ? {} : { continuedExisting: true }) };
      },
    };
    const relay = new Relay(store, p.advisor, orchestrator, { workspaceFor: async () => place });

    await relay.submit(projectId, sessionId, owner, "one");
    expect(runs[0]!.workspace!.existingSession).toEqual({ sessionId: SID });
    expect(runs[0]!.resumeNativeSessionId).toBeUndefined();
    // The existing session is told that Commander joined; it is not told it is a new session.
    expect(runs[0]!.prompt).toContain("Commander, the owner's control center, is continuing your existing session in this folder.");
    expect(runs[0]!.prompt).not.toContain("starting a new session");
    expect(await texts("system")).toEqual(["The orchestrator continued the existing Claude Code session 0f3c1a2b in this project's work location. No new session was started."]);

    // From then on it is this conversation's bound session: resumed by id, no second notice, no second introduction.
    await relay.submit(projectId, sessionId, owner, "two");
    expect(runs[1]!.resumeNativeSessionId).toBe(SID);
    expect(runs[1]!.prompt).toBe("look at the code");
    expect(await texts("system")).toHaveLength(1);
  });

  it("an existing session that cannot be continued fails the request; nothing claims it was continued", async () => {
    const place: { workspace: RunWorkspace; key: string } = { workspace: { kind: "local", path: "/srv/a", access: "read", allowedCommands: [], existingSession: { sessionId: "0f3c1a2b-1111-4222-8333-444455556666" } }, key: "local-existing-read" };
    const p = parties();
    const orchestrator: Orchestrator = {
      runtime: "claude-code",
      status: () => ready("claude-code"),
      run: async () => ({ ok: false, text: "", nativeSessionId: null, toolUses: [], error: "could not continue the project's existing Claude Code session (No conversation found); no new session was started in its place" }),
    };
    const relay = new Relay(store, p.advisor, orchestrator, { workspaceFor: async () => place });
    const out = await relay.submit(projectId, sessionId, owner, "one");
    expect(out.status === "answered" && out.answer.content.type === "text" ? out.answer.content.text : "").toContain("no new session was started in its place");
    expect((await store.listMessages(projectId, sessionId)).find((m) => m.kind === "instruction")!.deliveryState).toBe("failed");
    expect(await texts("system")).toEqual([]);
  });

  it("lets one request at a time into the same existing session, across the project's conversations", async () => {
    const SID = "0f3c1a2b-1111-4222-8333-444455556666";
    const place: { workspace: RunWorkspace; key: string } = { workspace: { kind: "local", path: "/srv/a", access: "read", allowedCommands: [], existingSession: { sessionId: SID } }, key: "local-existing-read" };
    const second = (await store.openSession(projectId, { title: "Other chat", participants: [owner, ACTORS.advisor, ACTORS.orchestrator] }, owner)).id;
    let inside = 0;
    let most = 0;
    let runs = 0;
    const p = parties();
    const orchestrator: Orchestrator = {
      runtime: "claude-code",
      status: () => ready("claude-code"),
      async run(req: OrchestratorRequest) {
        most = Math.max(most, ++inside);
        runs++;
        await new Promise((r) => setTimeout(r, 30));
        inside--;
        return { ok: true, text: "done", nativeSessionId: SID, toolUses: [], ...(req.resumeNativeSessionId ? {} : { continuedExisting: true }) };
      },
    };
    const relay = new Relay(store, p.advisor, orchestrator, { workspaceFor: async () => place });
    const out = await Promise.all([relay.submit(projectId, sessionId, owner, "one"), relay.submit(projectId, second, owner, "two")]);
    expect(out.map((o) => o.status)).toEqual(["answered", "answered"]);
    expect(runs).toBe(2);
    expect(most).toBe(1);
    // A failed run lets the next one in.
    const failing: Orchestrator = { ...orchestrator, run: async () => { throw new Error("boom"); } };
    const relay2 = new Relay(store, p.advisor, failing, { workspaceFor: async () => place });
    await Promise.all([relay2.submit(projectId, sessionId, owner, "three"), relay2.submit(projectId, second, owner, "four")]);
  });
});
