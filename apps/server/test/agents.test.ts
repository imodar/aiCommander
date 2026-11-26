import { afterEach, describe, expect, it } from "vitest";
import { type Advisor, type AdvisorRequest, type Orchestrator, type RoleAssignment, SwitchingAdvisor, SwitchingOrchestrator } from "@aicommander/relay";
import { createProject, login, openSession, startServer, type TestServer } from "./helpers";

let s: TestServer | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

const caps = { sendMessage: "supported", streamEvents: "supported", resume: "supported", cancel: "supported" } as const;
const advisor = (runtime: string): Advisor => ({
  runtime,
  status: () => ({ runtime, state: "ready", model: `${runtime} model`, capabilities: caps }),
  respond: async (req: AdvisorRequest) => ({ ok: true, text: `heard: ${await req.askOrchestrator("list")}`, orchestratorCalls: 1, nativeSessionId: `${runtime}-n1` }),
});
const orchestrator: Orchestrator = {
  runtime: "claude-code",
  status: () => ({ runtime: "claude-code", state: "ready", model: "local Claude Code session", capabilities: caps }),
  run: async () => ({ ok: true, text: "two packages", nativeSessionId: "orch-n1", toolUses: ["Glob"] }),
};

async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  let v = await fn();
  for (let i = 0; i < 100 && !ok(v); i++) {
    await new Promise((r) => setTimeout(r, 20));
    v = await fn();
  }
  return v;
}

describe("Agent Studio", () => {
  it("lists the team with each agent's runtime, state and where it works, all from the store", async () => {
    const choice: Record<string, RoleAssignment> = {};
    const lookup = { assignmentFor: async (role: string) => choice[role] ?? null };
    const adv = new SwitchingAdvisor(lookup, { providerId: "codex", model: null }, (a) => advisor(a.providerId === "claude-code" ? "claude-advisor" : a.providerId));
    const orch = new SwitchingOrchestrator(lookup, { providerId: "claude-code", model: null }, () => orchestrator);
    s = await startServer({ advisorRuntimes: { advisor: adv, orchestrator: orch }, runtimeLookup: lookup });
    const b = await login(s.app);

    let res = await s.app.inject({ method: "GET", url: "/api/agents", headers: b.headers() });
    expect(res.statusCode).toBe(200);
    let team = res.json().data as { agent: { id: string }; runtime: unknown; state: unknown; placements: unknown[] }[];
    expect(team.map((t) => t.agent.id)).toEqual(["advisor", "orchestrator"]);
    expect(team[0]).toMatchObject({ runtime: { providerId: "codex", model: null, source: "default" }, state: { state: "ready" }, placements: [] });

    const p = await createProject(s.app, b, "alpha");
    const sess = await openSession(s.app, b, p.id, "Chat");
    const msgUrl = `/api/projects/${p.id}/sessions/${sess.id}/messages`;
    expect((await s.app.inject({ method: "POST", url: msgUrl, headers: b.headers(), payload: { kind: "chat", content: { type: "text", text: "status?" } } })).statusCode).toBe(201);
    await waitFor(async () => (await s!.app.inject({ method: "GET", url: msgUrl, headers: b.headers() })).json().data.length, (n) => n >= 4);

    // The owner switches the advisor to Claude in Agent Studio: the team shows it, and the next message uses it.
    choice.advisor = { providerId: "claude-code", model: "claude-opus-5-5" };
    team = (await s.app.inject({ method: "GET", url: "/api/agents", headers: b.headers() })).json().data;
    expect(team[0]).toMatchObject({
      runtime: { providerId: "claude-code", model: "claude-opus-5-5", source: "assignment" },
      state: { state: "ready", model: "claude-advisor model" },
      placements: [{ projectId: p.id, projectName: "alpha", sessionId: sess.id, sessionTitle: "Chat", busy: false, binding: { runtime: "codex", nativeSessionId: "codex-n1" }, messagesSent: 2, lastMessage: { kind: "chat", preview: "heard: two packages" } }],
    });
    expect(team[1]).toMatchObject({ placements: [{ binding: { runtime: "claude-code", nativeSessionId: "orch-n1" }, messagesSent: 1 }] });
    expect(team[0]!.placements).toHaveLength(1);

    const act = (await s.app.inject({ method: "GET", url: "/api/agents/orchestrator/activity", headers: b.headers() })).json().data;
    expect(act).toMatchObject([{ projectName: "alpha", sessionTitle: "Chat", kind: "chat", text: "two packages" }]);
  });

  it("adds, renames and removes workers, keeps built-ins, and says plainly that workers are not dispatched to yet", async () => {
    s = await startServer();
    const b = await login(s.app);
    const add = await s.app.inject({ method: "POST", url: "/api/agents", headers: b.headers(), payload: { id: "reviewer", name: "Reviewer", description: "Checks PRs" } });
    expect(add.statusCode).toBe(201);
    expect((await s.app.inject({ method: "POST", url: "/api/agents", headers: b.headers(), payload: { id: "reviewer", name: "Again" } })).statusCode).toBe(409);
    expect((await s.app.inject({ method: "POST", url: "/api/agents", headers: b.headers(), payload: { id: "advisor", name: "Clash" } })).statusCode).toBe(409);
    expect((await s.app.inject({ method: "POST", url: "/api/agents", headers: b.headers(), payload: { id: "Bad Id", name: "x" } })).statusCode).toBe(400);

    expect((await s.app.inject({ method: "PATCH", url: "/api/agents/advisor", headers: b.headers(), payload: { name: "Strategy lead" } })).json()).toMatchObject({ id: "advisor", name: "Strategy lead", builtIn: true });
    const team = (await s.app.inject({ method: "GET", url: "/api/agents", headers: b.headers() })).json().data;
    expect(team.map((t: { agent: { id: string; name: string } }) => [t.agent.id, t.agent.name])).toEqual([["advisor", "Strategy lead"], ["orchestrator", "Orchestrator"], ["reviewer", "Reviewer"]]);
    expect(team[0].state).toMatchObject({ state: "not_configured" });
    expect(team[2]).toMatchObject({ agent: { roleClass: "worker" }, runtime: { source: "none" }, state: { state: "not_connected" } });

    expect((await s.app.inject({ method: "DELETE", url: "/api/agents/advisor", headers: b.headers() })).statusCode).toBe(409);
    expect((await s.app.inject({ method: "DELETE", url: "/api/agents/reviewer", headers: b.headers() })).statusCode).toBe(204);
    expect((await s.app.inject({ method: "GET", url: "/api/agents", headers: b.headers() })).json().data).toHaveLength(2);
  });

  it("refuses new advisor requests while AI writes are paused, and accepts them again after resume", async () => {
    const lookup = { assignmentFor: async () => null };
    const adv = new SwitchingAdvisor(lookup, { providerId: "codex", model: null }, (a) => advisor(a.providerId));
    const orch = new SwitchingOrchestrator(lookup, { providerId: "claude-code", model: null }, () => orchestrator);
    s = await startServer({ advisorRuntimes: { advisor: adv, orchestrator: orch }, runtimeLookup: lookup });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const sess = await openSession(s.app, b, p.id, "Chat");
    const msgUrl = `/api/projects/${p.id}/sessions/${sess.id}/messages`;
    const send = (text: string) => s!.app.inject({ method: "POST", url: msgUrl, headers: b.headers(), payload: { kind: "chat", content: { type: "text", text } } });

    await s.ctx.writePause.set(true, { kind: "owner", id: "modar" }, "drill");
    const refused = await send("status?");
    expect(refused.statusCode).toBe(423);
    expect((await s.app.inject({ method: "GET", url: msgUrl, headers: b.headers() })).json().data).toHaveLength(0);
    expect(JSON.stringify(await s.ctx.security.all())).toContain("advisor relay");

    await s.ctx.writePause.set(false, { kind: "owner", id: "modar" });
    expect((await send("status?")).statusCode).toBe(201);
    await waitFor(async () => (await s!.app.inject({ method: "GET", url: msgUrl, headers: b.headers() })).json().data.length, (n) => n >= 4);
  });

  it("is owner-only", async () => {
    s = await startServer();
    expect((await s.app.inject({ method: "GET", url: "/api/agents" })).statusCode).toBe(401);
  });
});
