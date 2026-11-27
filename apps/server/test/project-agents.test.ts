import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Advisor, type AdvisorRequest, type Orchestrator, type RoleAssignment } from "@aicommander/relay";
import { parseFrontmatter, projectAgentKey, readAgentFile } from "../src/agents/project-agents";
import { createProject, login, openSession, startServer, type TestServer } from "./helpers";

let s: TestServer | undefined;
const cleanups: string[] = [];
afterEach(async () => {
  await s?.close();
  s = undefined;
  for (const d of cleanups.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("agent file frontmatter", () => {
  it("reads name, description, model and tools, and falls back to the file name and first line", () => {
    const md = "---\nname: code-reviewer\ndescription: >\n  Reviews PRs\n  for bugs.\nmodel: sonnet\ntools:\n  - Read\n  - Grep\n---\n\nYou review code.\n";
    expect(parseFrontmatter(md)).toMatchObject({ name: "code-reviewer", description: "Reviews PRs for bugs.", model: "sonnet", tools: ["Read", "Grep"] });
    expect(readAgentFile(".claude/agents/x.md", "---\nname: \"a\"\ntools: Read, Bash\n---\n# Plans the sprint\n")).toEqual({ name: "a", description: "Plans the sprint", model: null, tools: ["Read", "Bash"], skills: [], effort: null, prompt: "# Plans the sprint" });
    expect(readAgentFile(".claude/agents/writer.md", "Writes docs.\n")).toEqual({ name: "writer", description: "Writes docs.", model: null, tools: [], skills: [], effort: null, prompt: "Writes docs." });
    expect(readAgentFile("a.md", "---\ntools: [Read, \"Glob\"]\n---\n").tools).toEqual(["Read", "Glob"]);
    const key = projectAgentKey("p_1", ".claude/agents/x.md", "Very Long Agent Name That Keeps Going On");
    expect(key).toMatch(/^[a-z][a-z0-9-]{0,39}$/);
    expect(projectAgentKey("p_2", ".claude/agents/x.md", "x")).not.toBe(projectAgentKey("p_1", ".claude/agents/x.md", "x"));
  });
});

describe("project agent map", () => {
  it("lists the agents defined in the project's files with the model each will use", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "aic-pa-"));
    cleanups.push(base);
    const repo = path.join(base, "repos", "demo");
    await mkdir(path.join(repo, ".claude", "agents"), { recursive: true });
    await writeFile(path.join(repo, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews every PR\nmodel: opus\ntools: Read, Grep\n---\nBody\n");
    await writeFile(path.join(repo, ".claude", "agents", "planner.md"), "---\nname: planner\ndescription: Plans work\n---\n");
    const choice: Record<string, RoleAssignment> = {};
    s = await startServer({ config: { importRoots: [path.join(base, "repos")] }, runtimeLookup: { assignmentFor: async (r) => choice[r] ?? null } });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "demo", [{ kind: "workspace", uri: repo, readOnly: true }]);
    const url = `/api/projects/${p.id}/agents`;

    let view = (await s.app.inject({ method: "GET", url, headers: b.headers() })).json().data;
    expect(view).toEqual({ importedAt: null, commit: null, agents: [] });

    expect((await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/brain/import`, headers: b.headers(), payload: {} })).statusCode).toBe(201);
    view = (await s.app.inject({ method: "GET", url, headers: b.headers() })).json().data;
    const byName = Object.fromEntries(view.agents.map((a: { name: string }) => [a.name, a]));
    expect(byName.reviewer).toMatchObject({ path: ".claude/agents/reviewer.md", description: "Reviews every PR", declaredModel: "opus", tools: ["Read", "Grep"], runtime: { model: "opus", source: "file" } });
    expect(byName.planner).toMatchObject({ declaredModel: null, runtime: { source: "none" } });

    choice[byName.reviewer.roleKey] = { providerId: "claude-code", model: "claude-sonnet-5-5" };
    view = (await s.app.inject({ method: "GET", url, headers: b.headers() })).json().data;
    expect(view.agents.find((a: { name: string }) => a.name === "reviewer").runtime).toEqual({ providerId: "claude-code", model: "claude-sonnet-5-5", source: "assignment" });

    expect((await s.app.inject({ method: "GET", url: "/api/projects/nope/agents", headers: b.headers() })).statusCode).toBe(400);

    // Only Claude Code models can run inside the Claude Code orchestrator: say so instead of pretending.
    choice[byName.planner.roleKey] = { providerId: "codex", model: null };
    view = (await s.app.inject({ method: "GET", url, headers: b.headers() })).json().data;
    expect(view.agents.find((a: { name: string }) => a.name === "planner")).toMatchObject({ subagent: "planner", runnable: false, notRunnableReason: expect.stringMatching(/only Claude Code models/) });
    expect(view.agents.find((a: { name: string }) => a.name === "reviewer")).toMatchObject({ subagent: "reviewer", runnable: true, uses: 0, lastUsed: null });
  });

  it("offers the project's agents to the orchestrator on their chosen model, and shows what each one worked on", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "aic-pa-"));
    cleanups.push(base);
    const repo = path.join(base, "repos", "demo");
    await mkdir(path.join(repo, ".claude", "agents"), { recursive: true });
    await writeFile(path.join(repo, ".claude", "agents", "reviewer.md"), "---\nname: Reviewer\ndescription: Reviews every PR\nmodel: opus\ntools: Read, Bash\n---\nYou review pull requests.\n");
    const choice: Record<string, RoleAssignment> = {};
    const caps = { sendMessage: "supported", streamEvents: "supported", resume: "supported", cancel: "supported" } as const;
    const seen: unknown[] = [];
    const advisor: Advisor = { runtime: "claude-advisor", status: () => ({ runtime: "claude-advisor", state: "ready", capabilities: caps }), respond: async (req: AdvisorRequest) => ({ ok: true, text: await req.askOrchestrator("review it"), orchestratorCalls: 1 }) };
    const orchestrator: Orchestrator = {
      runtime: "claude-code",
      status: () => ({ runtime: "claude-code", state: "ready", capabilities: caps }),
      run: async (req) => (seen.push(req.agents), { ok: true, text: "reviewed: looks fine", nativeSessionId: "n1", toolUses: ["Task:reviewer", "Read"] }),
    };
    const lookup = { assignmentFor: async (r: string) => choice[r] ?? null };
    s = await startServer({ config: { importRoots: [path.join(base, "repos")] }, advisorRuntimes: { advisor, orchestrator }, runtimeLookup: lookup });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "demo", [{ kind: "workspace", uri: repo, readOnly: true }]);
    await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/brain/import`, headers: b.headers(), payload: {} });
    const key = (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/agents`, headers: b.headers() })).json().data.agents[0].roleKey;
    choice[key] = { providerId: "claude-code", model: "sonnet" };

    const sess = await openSession(s.app, b, p.id, "Review");
    const msgUrl = `/api/projects/${p.id}/sessions/${sess.id}/messages`;
    await s.app.inject({ method: "POST", url: msgUrl, headers: b.headers(), payload: { kind: "chat", recipients: [{ kind: "agent", id: "openai:advisor" }, { kind: "agent", id: "claude-code:orchestrator" }], content: { type: "text", text: "review the PR" } } });
    for (let i = 0; i < 100 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(seen[0]).toEqual({ reviewer: { description: "Reviews every PR", prompt: "You review pull requests.", tools: ["Read", "Bash"], model: "sonnet" } });

    let agent: { uses: number; lastUsed: { sessionTitle: string; preview: string } | null } | undefined;
    for (let i = 0; i < 100 && !agent?.uses; i++) {
      agent = (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/agents`, headers: b.headers() })).json().data.agents[0];
      if (!agent?.uses) await new Promise((r) => setTimeout(r, 20));
    }
    expect(agent).toMatchObject({ uses: 1, lastUsed: { sessionTitle: "Review", preview: "reviewed: looks fine" } });
    for (let i = 0; i < 100 && (await s.app.inject({ method: "GET", url: msgUrl, headers: b.headers() })).json().data.length < 4; i++) await new Promise((r) => setTimeout(r, 20));
  });
});

describe("working now", () => {
  it("marks only the role that is actually working, even before any runtime is bound", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const caps = { sendMessage: "supported", streamEvents: "supported", resume: "supported", cancel: "supported" } as const;
    const advisor: Advisor = { runtime: "claude-advisor", status: () => ({ runtime: "claude-advisor", state: "ready", capabilities: caps }), respond: async (req: AdvisorRequest) => ({ ok: true, text: await req.askOrchestrator("go"), orchestratorCalls: 1 }) };
    const orchestrator: Orchestrator = {
      runtime: "claude-code",
      status: () => ({ runtime: "claude-code", state: "ready", capabilities: caps }),
      run: async () => (started(), await gate, { ok: true, text: "done", nativeSessionId: "n1", toolUses: [] }),
    };
    s = await startServer({ advisorRuntimes: { advisor, orchestrator } });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const sess = await openSession(s.app, b, p.id, "Chat");
    await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/sessions/${sess.id}/messages`, headers: b.headers(), payload: { kind: "chat", recipients: [{ kind: "agent", id: "openai:advisor" }, { kind: "agent", id: "claude-code:orchestrator" }], content: { type: "text", text: "hi" } } });
    await running;
    const team = (await s.app.inject({ method: "GET", url: "/api/agents", headers: b.headers() })).json().data;
    const busy = (id: string) => team.find((t: { agent: { id: string } }) => t.agent.id === id).placements.map((pl: { busy: boolean }) => pl.busy);
    expect(busy("orchestrator")).toEqual([true]);
    expect(busy("advisor")).toEqual([false]);
    release();
    for (let i = 0; i < 100 && s.app && (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/sessions/${sess.id}/messages`, headers: b.headers() })).json().data.length < 4; i++) await new Promise((r) => setTimeout(r, 20));
  });
});
