import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Advisor, AdvisorRequest, Orchestrator, OrchestratorRequest } from "@aicommander/relay";
import { libraryPath } from "../src/team/central-agents";
import { commandOf } from "../src/team/commands";
import { isRepoUrl } from "../src/team/worktrees";
import { type MemberRunner, parseAssignments, TaskService } from "../src/team/service";
import { createProject, login, openSession, startServer, type TestServer } from "./helpers";

let s: TestServer | undefined;
const cleanups: string[] = [];
afterEach(async () => {
  await s?.close();
  s = undefined;
  for (const d of cleanups.splice(0)) await rm(d, { recursive: true, force: true });
});

const caps = { sendMessage: "supported", streamEvents: "supported", resume: "supported", cancel: "supported" } as const;

async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  let v = await fn();
  for (let i = 0; i < 200 && !ok(v); i++) {
    await new Promise((r) => setTimeout(r, 20));
    v = await fn();
  }
  return v;
}

/** A repo with a nested agents tree, as big projects have it. */
async function repoWithAgents(): Promise<{ base: string; repo: string }> {
  const base = await mkdtemp(path.join(os.tmpdir(), "aic-team-"));
  cleanups.push(base);
  const repo = path.join(base, "repos", "plus");
  await mkdir(path.join(repo, ".claude", "agents", "backend"), { recursive: true });
  await mkdir(path.join(repo, "modules", "hr", ".claude", "agents"), { recursive: true });
  await writeFile(path.join(repo, ".claude", "agents", "lead.md"), "---\nname: lead\ndescription: Leads the work\n---\nYou lead.\n");
  await writeFile(path.join(repo, ".claude", "agents", "backend", "db.md"), "---\nname: db-expert\ndescription: Databases\nmodel: sonnet\n---\nYou know databases.\n");
  await writeFile(path.join(repo, "modules", "hr", ".claude", "agents", "lead.md"), "---\nname: lead\ndescription: HR lead\n---\nHR.\n");
  return { base, repo };
}

describe("task assignments in an orchestrator answer", () => {
  it("takes the block out of the text and reads each task; a broken block is reported, not guessed", () => {
    const r = parseAssignments('Plan below.\n<commander-tasks>[{"assignee":"Claude-B","title":"Fix login","brief":"in auth.ts"},{"title":"x"}]</commander-tasks>');
    expect(r.text).toBe("Plan below.");
    expect(r.assignments).toEqual([{ assignee: "claude-b", title: "Fix login", brief: "in auth.ts" }]);
    expect(r.errors).toEqual(["an entry without assignee and title was ignored"]);
    expect(parseAssignments("a <commander-tasks>not json</commander-tasks>").errors[0]).toMatch(/not valid JSON/);
    // Only a block that ends the answer counts: one quoted earlier is text.
    const quoted = parseAssignments('Example: <commander-tasks>[{"assignee":"a","title":"t"}]</commander-tasks> and more text.');
    expect(quoted.assignments).toEqual([]);
  });

  it("knows Commander's own chat commands and nothing else", () => {
    expect(commandOf("/status")).toBe("status");
    expect(commandOf(" /Doctor ")).toBe("doctor");
    expect(commandOf("/status please")).toBeNull();
    expect(commandOf("/restart")).toBeNull();
  });

  it("pushes only to the project's own repository on github.com", () => {
    for (const u of ["https://github.com/acme/app.git", "git@github.com:acme/app.git", "ssh://git@github.com/acme/app", "https://x-access-token@github.com/Acme/App/"]) expect(isRepoUrl(u, "acme/app")).toBe(true);
    for (const u of ["https://evilgithub.com/acme/app", "https://github.com.evil.io/acme/app", "git@github.com:acme/app2.git", "https://github.com/acme/app/../x", "file:///tmp/acme/app"]) expect(isRepoUrl(u, "acme/app")).toBe(false);
  });

  it("maps a project agent file to a library path that keeps its folders", () => {
    expect(libraryPath("plus", ".claude/agents/backend/db.md")).toBe("plus/backend/db.md");
    expect(libraryPath("", "modules/hr/.claude/agents/lead.md")).toBe("modules/hr/lead.md");
    expect(libraryPath("", "docs/readme.md")).toBeNull();
  });
});

describe("central agents and the per-project choice", () => {
  it("keeps a central library, copies a project's tree into it, and passes the orchestrator only the chosen set", async () => {
    const { base, repo } = await repoWithAgents();
    const seen: OrchestratorRequest["agents"][] = [];
    const advisor: Advisor = { runtime: "claude-advisor", status: () => ({ runtime: "claude-advisor", state: "ready", capabilities: caps }), respond: async (req: AdvisorRequest) => ({ ok: true, text: await req.askOrchestrator("go"), orchestratorCalls: 1 }) };
    const orchestrator: Orchestrator = { runtime: "claude-code", status: () => ({ runtime: "claude-code", state: "ready", capabilities: caps }), run: async (req) => (seen.push(req.agents), { ok: true, text: "ok", nativeSessionId: null, toolUses: [] }) };
    s = await startServer({ config: { importRoots: [path.join(base, "repos")] }, advisorRuntimes: { advisor, orchestrator } });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "plus", [{ kind: "workspace", uri: repo, readOnly: true }]);
    const team = async () => (await s!.app.inject({ url: `/api/projects/${p.id}/team`, headers: b.headers() })).json().data;

    // A new project: nothing chosen, nothing found.
    expect((await team()).agents).toEqual({ mode: null, effective: "legacy", projectAgentsFound: 0, centralAgents: 0, needsChoice: false });

    // Central library: add, read, edit, refuse a bad path.
    let res = await s.app.inject({ method: "POST", url: "/api/central-agents", headers: b.headers(), payload: { path: "core/reviewer.md", markdown: "---\nname: reviewer\ndescription: Reviews code\n---\nReview carefully.\n" } });
    expect(res.statusCode).toBe(201);
    const reviewer = res.json().meta;
    expect(reviewer).toMatchObject({ path: "core/reviewer.md", name: "reviewer", description: "Reviews code" });
    expect((await s.app.inject({ method: "POST", url: "/api/central-agents", headers: b.headers(), payload: { path: "../x.md", markdown: "x" } })).statusCode).toBe(400);
    expect((await s.app.inject({ method: "POST", url: "/api/central-agents", headers: b.headers(), payload: { path: "core/reviewer.md", markdown: "x" } })).statusCode).toBe(409);
    res = await s.app.inject({ method: "PUT", url: `/api/central-agents/${reviewer.id}`, headers: b.headers(), payload: { path: "core/reviewer.md", markdown: "---\nname: reviewer\ndescription: Reviews PRs\n---\nReview PRs.\n" } });
    expect(res.json().meta.description).toBe("Reviews PRs");

    // Import finds the project's own nested tree: the owner now has to choose.
    await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/brain/import`, headers: b.headers(), payload: {} });
    expect((await team()).agents).toMatchObject({ mode: null, projectAgentsFound: 3, centralAgents: 1, needsChoice: true });

    // Central chosen: only the library goes to the orchestrator; the project's folder is never passed.
    res = await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/agents`, headers: b.headers(), payload: { mode: "central" } });
    expect(res.json().agents).toMatchObject({ mode: "central", effective: "central", needsChoice: false });
    const sess = await openSession(s.app, b, p.id, "Chat");
    const send = async (text: string) => {
      const before = seen.length;
      await s!.app.inject({ method: "POST", url: `/api/projects/${p.id}/sessions/${sess.id}/messages`, headers: b.headers(), payload: { kind: "chat", recipients: [{ kind: "agent", id: "openai:advisor" }, { kind: "agent", id: "claude-code:orchestrator" }], content: { type: "text", text } } });
      await waitFor(async () => seen.length, (n) => n > before);
      await waitFor(async () => s!.ctx.relay!.isRunning(sess.id as never), (r) => !r);
    };
    await send("one");
    expect(Object.keys(seen.at(-1) ?? {})).toEqual(["reviewer"]);

    // Project chosen: only the project's agents.
    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/agents`, headers: b.headers(), payload: { mode: "project" } });
    await send("two");
    expect(Object.keys(seen.at(-1) ?? {}).sort()).toEqual(["db-expert", "lead"]);

    // None: the orchestrator works alone.
    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/agents`, headers: b.headers(), payload: { mode: "none" } });
    await send("three");
    expect(seen.at(-1)).toBeUndefined();

    // Copy the project's tree into the library, folders kept; copying again replaces instead of duplicating.
    res = await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/agents/copy-to-central`, headers: b.headers(), payload: { folder: "plus" } });
    expect(res.json()).toMatchObject({ copied: 3, replaced: 0, skipped: [] });
    res = await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/agents/copy-to-central`, headers: b.headers(), payload: { folder: "plus" } });
    expect(res.json()).toMatchObject({ copied: 0, replaced: 3 });
    const lib = (await s.app.inject({ url: "/api/central-agents", headers: b.headers() })).json().data.map((a: { path: string }) => a.path);
    expect(lib).toEqual(["core/reviewer.md", "plus/backend/db.md", "plus/lead.md", "plus/modules/hr/lead.md"]);

    expect((await s.app.inject({ method: "DELETE", url: `/api/central-agents/${reviewer.id}`, headers: b.headers() })).statusCode).toBe(204);
    expect((await s.app.inject({ url: `/api/central-agents/${reviewer.id}`, headers: b.headers() })).statusCode).toBe(404);
  });

  it("refuses the project choice when the project has no agents", async () => {
    s = await startServer();
    const b = await login(s.app);
    const p = await createProject(s.app, b, "empty");
    expect((await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/agents`, headers: b.headers(), payload: { mode: "project" } })).statusCode).toBe(409);
    expect((await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/agents`, headers: b.headers(), payload: { mode: "central" } })).statusCode).toBe(200);
  });
});

describe("member accounts and tasks", () => {
  it("runs tasks the orchestrator assigns on each member's account, one at a time per member, and reports back", async () => {
    const runs: { member: string; env: Record<string, string>; prompt: string }[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const runner: MemberRunner = ({ member, env }) => ({
      runtime: "claude-code",
      status: () => ({ runtime: "claude-code", state: "ready", capabilities: caps }),
      run: async (req) => {
        runs.push({ member: member.name, env, prompt: req.prompt });
        if (member.name === "claude-a" && runs.filter((r) => r.member === "claude-a").length === 1) await gate;
        return { ok: true, text: `${member.name} did it`, nativeSessionId: null, toolUses: [], costUsd: 0.1, numTurns: 2 };
      },
    });
    const asked: string[] = [];
    let answer = 'Splitting it.\n<commander-tasks>[{"assignee":"claude-a","title":"Backend part","brief":"api/"},{"assignee":"claude-b","title":"Frontend part","brief":"web/"},{"assignee":"claude-a","title":"Second backend part","brief":"db/"},{"assignee":"ghost","title":"Nobody"}]</commander-tasks>';
    const advisor: Advisor = { runtime: "claude-advisor", status: () => ({ runtime: "claude-advisor", state: "ready", capabilities: caps }), respond: async (req: AdvisorRequest) => ({ ok: true, text: await req.askOrchestrator("build it"), orchestratorCalls: 1 }) };
    const orchestrator: Orchestrator = { runtime: "claude-code", status: () => ({ runtime: "claude-code", state: "ready", capabilities: caps }), run: async (req) => (asked.push(req.prompt), { ok: true, text: answer, nativeSessionId: null, toolUses: [] }) };
    s = await startServer({ secrets: true, advisorRuntimes: { advisor, orchestrator }, memberRunner: runner });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const acc = (await s.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "claude-cli", label: "Second Max" } })).json();
    const codex = (await s.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "codex-cli", label: "Codex" } })).json();

    // Only Claude Code sign-ins can be members; names are unique.
    let res = await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/members`, headers: b.headers(), payload: { members: [{ name: "codex-1", accountId: codex.id, model: null }] } });
    expect(res.statusCode).toBe(400);
    res = await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/members`, headers: b.headers(), payload: { members: [{ name: "x", accountId: "system-claude", model: null }, { name: "x", accountId: acc.id, model: null }] } });
    expect(res.statusCode).toBe(400);
    res = await s.app.inject({
      method: "PUT",
      url: `/api/projects/${p.id}/team/members`,
      headers: b.headers(),
      payload: { members: [{ name: "claude-a", accountId: "system-claude", model: null, role: "backend" }, { name: "claude-b", accountId: acc.id, model: "sonnet", role: "frontend" }] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().members.map((m: { name: string; account: { label: string } }) => [m.name, m.account.label])).toEqual([["claude-a", "This machine's Claude sign-in"], ["claude-b", "Second Max"]]);

    const sess = await openSession(s.app, b, p.id, "Build");
    const msgs = `/api/projects/${p.id}/sessions/${sess.id}/messages`;
    await s.app.inject({ method: "POST", url: msgs, headers: b.headers(), payload: { kind: "chat", recipients: [{ kind: "agent", id: "openai:advisor" }, { kind: "agent", id: "claude-code:orchestrator" }], content: { type: "text", text: "build the feature" } } });
    await waitFor(async () => asked.length, (n) => n > 0);

    // The orchestrator was told who it can assign to, and how.
    expect(asked[0]).toContain("- claude-a: backend (runs 1 at once; 0 open task(s))");
    expect(asked[0]).toContain("<commander-tasks>");

    const tasksUrl = `/api/projects/${p.id}/tasks`;
    const view = async () => (await s!.app.inject({ url: tasksUrl, headers: b.headers() })).json().data;
    let v = await waitFor(view, (x) => x.tasks.length === 3 && x.tasks.some((t: { state: string }) => t.state === "running"));
    const by = (title: string) => v.tasks.find((t: { title: string }) => t.title === title);
    expect(by("Backend part")).toMatchObject({ assignee: "claude-a", state: "running", createdBy: "orchestrator", sessionId: sess.id });
    // claude-a has one task at a time: its second one waits.
    expect(by("Second backend part").state).toBe("queued");

    // The reply the owner sees has no raw block, and says what was assigned and what was not.
    const chat = await waitFor(async () => (await s!.app.inject({ url: msgs, headers: b.headers() })).json().data, (m) => m.some((x: { sender: { id: string }; kind: string }) => x.kind === "chat" && x.sender.id === "claude-code:orchestrator"));
    const reply = chat.find((x: { sender: { id: string }; kind: string }) => x.kind === "chat" && x.sender.id === "claude-code:orchestrator").content.text as string;
    expect(reply).not.toContain("<commander-tasks>");
    expect(reply).toContain("Commander assigned 3 task(s)");
    expect(reply).toMatch(/"Nobody" for ghost was not created/);

    // claude-b's task finished on its own account's profile.
    v = await waitFor(view, (x) => x.tasks.some((t: { title: string; state: string }) => t.title === "Frontend part" && t.state === "done"));
    expect(by("Frontend part")).toMatchObject({ result: "claude-b did it", ranAs: { accountLabel: "Second Max", model: "sonnet", access: "read" }, costUsd: 0.1 });
    expect(runs.find((r) => r.member === "claude-b")!.env.CLAUDE_CONFIG_DIR).toBe(path.join(s.root, "secrets", "profiles", acc.id));
    expect(runs.find((r) => r.member === "claude-b")!.prompt).toContain('you are "claude-b"');

    release();
    v = await waitFor(view, (x) => x.tasks.every((t: { state: string }) => t.state === "done"));
    expect(v.log.map((l: { text: string }) => l.text)).toContain('finished "Second backend part"');

    // The outcome reaches the conversation, and the orchestrator hears it in its next brief.
    const after = await waitFor(async () => (await s!.app.inject({ url: msgs, headers: b.headers() })).json().data, (m) => m.filter((x: { kind: string }) => x.kind === "system").length >= 3);
    expect(after.some((x: { content: { text: string } }) => x.content.text.startsWith('claude-b finished "Frontend part"'))).toBe(true);
    answer = "noted";
    await s.app.inject({ method: "POST", url: msgs, headers: b.headers(), payload: { kind: "chat", recipients: [{ kind: "agent", id: "openai:advisor" }, { kind: "agent", id: "claude-code:orchestrator" }], content: { type: "text", text: "status?" } } });
    await waitFor(async () => asked.length, (n) => n > 1);
    expect(asked[1]).toContain('- claude-b, "Frontend part": done. claude-b did it');
    await waitFor(async () => s!.ctx.relay!.isRunning(sess.id as never), (r) => !r);
  });

  it("runs a GLM member through Claude Code with its Z.ai key, on this machine only", async () => {
    const runs: { env: Record<string, string>; model: string | null }[] = [];
    const runner: MemberRunner = ({ member, env }) => ({
      runtime: "claude-code",
      status: () => ({ runtime: "claude-code", state: "ready", capabilities: caps }),
      run: async () => (runs.push({ env, model: member.model }), { ok: true, text: "glm did it", nativeSessionId: null, toolUses: [] }),
    });
    const okFetch = (async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    s = await startServer({ secrets: true, memberRunner: runner, fetch: okFetch });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const zai = await s.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "zai-api-key", label: "GLM", secret: "zai-test-key-123456" } });
    expect(zai.statusCode).toBe(201);
    const res = await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/members`, headers: b.headers(), payload: { members: [{ name: "glm-coder", accountId: zai.json().id, model: null, role: "bulk coding" }] } });
    expect(res.statusCode).toBe(200);
    const url = `/api/projects/${p.id}/tasks`;
    await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { title: "Port module", assignee: "glm-coder" } });
    const v = await waitFor(async () => (await s!.app.inject({ url, headers: b.headers() })).json().data, (x) => x.tasks[0]?.state === "done");
    expect(v.tasks[0].result).toBe("glm did it");
    expect(runs[0]!.env).toEqual({ ANTHROPIC_AUTH_TOKEN: "zai-test-key-123456", ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" });
  });

  it("lets the owner assign and cancel a task, and refuses an unknown member", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const runner: MemberRunner = () => ({
      runtime: "claude-code",
      status: () => ({ runtime: "claude-code", state: "ready", capabilities: caps }),
      run: async (req) => {
        await Promise.race([gate, new Promise((r) => req.signal.addEventListener("abort", r))]);
        return { ok: false, text: "", nativeSessionId: null, error: "cancelled", toolUses: [] };
      },
    });
    s = await startServer({ memberRunner: runner });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/members`, headers: b.headers(), payload: { members: [{ name: "solo", accountId: "system-claude", model: null }] } });
    const url = `/api/projects/${p.id}/tasks`;
    expect((await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { title: "x", assignee: "ghost" } })).statusCode).toBe(400);
    const t1 = (await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { title: "Long job", brief: "go", assignee: "solo" } })).json();
    const t2 = (await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { title: "Next job", assignee: "solo" } })).json();
    const view = async () => (await s!.app.inject({ url, headers: b.headers() })).json().data;
    await waitFor(view, (v) => v.tasks.some((t: { id: string; state: string }) => t.id === t1.id && t.state === "running"));
    // Cancelling the queued one never starts it; cancelling the running one stops it.
    expect((await s.app.inject({ method: "POST", url: `${url}/${t2.id}/cancel`, headers: b.headers() })).json().state).toBe("cancelled");
    await s.app.inject({ method: "POST", url: `${url}/${t1.id}/cancel`, headers: b.headers() });
    const v = await waitFor(view, (x) => x.tasks.every((t: { state: string }) => t.state === "cancelled"));
    expect(v.tasks).toHaveLength(2);
    expect((await s.app.inject({ method: "POST", url: `${url}/${t1.id}/cancel`, headers: b.headers() })).statusCode).toBe(409);
    release();
  });

  it("marks a task that was running during a restart as interrupted and never re-runs it", async () => {
    s = await startServer();
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const at = new Date().toISOString();
    await s.store.files.writeText(["projects", p.id, "tasks", "tasks.json"], JSON.stringify({ version: 1, tasks: [{ id: "task_0123456789abcdef", projectId: p.id, title: "Was running", brief: "", assignee: "solo", state: "running", createdBy: "owner", createdAt: at, startedAt: at }], log: [] }));
    // A new task service over the same data does what a restart does.
    let ran = false;
    const tasks = new TaskService({ store: s.store, team: { settings: async () => null } as never, accounts: s.ctx.accounts, workspace: s.ctx.workspace, runner: () => ((ran = true), {}) as never });
    await tasks.recover();
    const v = await tasks.view(p.id as never);
    expect(v.tasks[0]).toMatchObject({ state: "interrupted", error: expect.stringMatching(/not run again/) });
    expect(ran).toBe(false);
  });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

describe("each edit task on its own copy", () => {
  it("runs pieces in parallel on their own branches, merges them for the lead's review, and leaves the shared folder untouched", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "aic-wt-"));
    cleanups.push(base);
    const repo = path.join(base, "repos", "plus");
    await mkdir(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    await writeFile(path.join(repo, "README.md"), "hello\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");

    let live = 0;
    let most = 0;
    const prompts: string[] = [];
    const runner: MemberRunner = ({ member }) => ({
      runtime: "claude-code",
      status: () => ({ runtime: "claude-code", state: "ready", capabilities: caps }),
      run: async (req) => {
        prompts.push(req.prompt);
        const dir = req.workspace!.path;
        expect(dir).not.toBe(repo);
        live++;
        most = Math.max(most, live);
        await new Promise((r) => setTimeout(r, 60));
        live--;
        if (req.prompt.includes("The pieces of this task have ended")) {
          await writeFile(path.join(dir, "review.txt"), "reviewed\n");
          return { ok: true, text: "Reviewed and fixed.", nativeSessionId: null, toolUses: [] };
        }
        if (req.prompt.includes("Task: Feature")) {
          await writeFile(path.join(dir, "lead.txt"), "plan\n");
          return { ok: true, text: 'Split.\n<commander-tasks>[{"assignee":"helper","title":"Part A","brief":"a"},{"assignee":"helper","title":"Part B","brief":"b"}]</commander-tasks>', nativeSessionId: null, toolUses: [] };
        }
        const part = req.prompt.includes("Task: Part A") ? "A" : "B";
        await writeFile(path.join(dir, `${part}.txt`), `${member.name} ${part}\n`);
        // Both pieces change the same file: the second one to merge conflicts.
        await writeFile(path.join(dir, "shared.txt"), `${part}\n`);
        return { ok: true, text: `did ${part}`, nativeSessionId: null, toolUses: [] };
      },
    });
    s = await startServer({ config: { workspaceRoots: [path.join(base, "repos")], orchestratorWrites: true }, memberRunner: runner });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "plus");
    expect((await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/workspace`, headers: b.headers(), payload: { location: { kind: "local", path: repo }, access: "write", allowedCommands: [] } })).statusCode).toBe(200);
    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/members`, headers: b.headers(), payload: { members: [{ name: "lead", accountId: "system-claude", model: null }, { name: "helper", accountId: "system-claude", model: null, parallel: 2 }] } });
    const url = `/api/projects/${p.id}/tasks`;
    const t = (await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { title: "Feature", assignee: "lead" } })).json();
    const view = async () => (await s!.app.inject({ url, headers: b.headers() })).json().data;
    const v = await waitFor(view, (x) => x.tasks.find((y: { id: string }) => y.id === t.id)?.state === "done");
    const lead = v.tasks.find((y: { id: string }) => y.id === t.id);
    const pieces = v.tasks.filter((y: { parentId?: string }) => y.parentId === t.id);

    // The pieces ran at once (helper runs 2 at a time), each on its own branch.
    expect(pieces).toHaveLength(2);
    expect(most).toBe(2);
    expect(pieces.map((x: { work: { state: string } }) => x.work.state).sort()).toEqual(["conflict", "merged"]);
    // The lead was told what merged and got the conflicting piece as a diff.
    const review = prompts.find((x) => x.includes("The pieces of this task have ended"))!;
    expect(review).toContain("merged into your copy");
    expect(review).toContain("did NOT merge cleanly");

    // The lead's branch has everything; the shared folder has nothing of it and is clean.
    expect(lead.work).toMatchObject({ branch: `aicommander/task-${t.id.slice(5)}`, baseBranch: "main", state: "ready" });
    expect(lead.work.changes).toContain("review.txt");
    const files = git(repo, "ls-tree", "-r", "--name-only", lead.work.branch).split("\n");
    expect(files).toEqual(expect.arrayContaining(["README.md", "lead.txt", "review.txt", "shared.txt"]));
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    await expect(readFile(path.join(repo, "lead.txt"))).rejects.toThrow();
    // The pieces' branches are gone once the lead has their work.
    expect(git(repo, "branch", "--format=%(refname:short)", "--list", "aicommander/*")).toBe(lead.work.branch);

    // A piece's work belongs to its lead: it is never discarded or sent on its own.
    expect((await s.app.inject({ method: "POST", url: `${url}/${pieces[0].id}/discard`, headers: b.headers() })).statusCode).toBe(409);
    // Without a GitHub repository bound, it cannot be sent; discarding leaves the project as it was.
    expect((await s.app.inject({ method: "POST", url: `${url}/${t.id}/publish`, headers: b.headers() })).statusCode).toBe(409);
    const d = await s.app.inject({ method: "POST", url: `${url}/${t.id}/discard`, headers: b.headers() });
    expect(d.json().work.state).toBe("discarded");
    expect(git(repo, "branch", "--list", "aicommander/*")).toBe("");
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("refuses an edit task when the work location is not a git checkout", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "aic-wt-"));
    cleanups.push(base);
    const folder = path.join(base, "repos", "plain");
    await mkdir(folder, { recursive: true });
    let ran = false;
    const runner: MemberRunner = () => ({ runtime: "claude-code", status: () => ({ runtime: "claude-code", state: "ready", capabilities: caps }), run: async () => ((ran = true), { ok: true, text: "x", nativeSessionId: null, toolUses: [] }) });
    s = await startServer({ config: { workspaceRoots: [path.join(base, "repos")], orchestratorWrites: true }, memberRunner: runner });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "plain");
    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/workspace`, headers: b.headers(), payload: { location: { kind: "local", path: folder }, access: "write", allowedCommands: [] } });
    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/members`, headers: b.headers(), payload: { members: [{ name: "solo", accountId: "system-claude", model: null }] } });
    const url = `/api/projects/${p.id}/tasks`;
    await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { title: "Edit", assignee: "solo" } });
    const v = await waitFor(async () => (await s!.app.inject({ url, headers: b.headers() })).json().data, (x) => x.tasks[0]?.state === "failed");
    expect(v.tasks[0].error).toMatch(/not a git checkout/);
    expect(ran).toBe(false);
  });
});

describe("chat commands", () => {
  it("answers /status and /tasks itself, without calling the advisor", async () => {
    let called = 0;
    const advisor: Advisor = { runtime: "claude-advisor", status: () => ({ runtime: "claude-advisor", state: "ready", capabilities: caps }), respond: async () => ((called++), { ok: true, text: "x", orchestratorCalls: 0 }) };
    const orchestrator: Orchestrator = { runtime: "claude-code", status: () => ({ runtime: "claude-code", state: "ready", capabilities: caps }), run: async () => ({ ok: true, text: "x", nativeSessionId: null, toolUses: [] }) };
    s = await startServer({ advisorRuntimes: { advisor, orchestrator } });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/team/members`, headers: b.headers(), payload: { members: [{ name: "solo", accountId: "system-claude", model: null, parallel: 3 }] } });
    const sess = await openSession(s.app, b, p.id, "Ops");
    const msgs = `/api/projects/${p.id}/sessions/${sess.id}/messages`;
    expect((await s.app.inject({ method: "POST", url: msgs, headers: b.headers(), payload: { kind: "chat", recipients: [{ kind: "agent", id: "openai:advisor" }, { kind: "agent", id: "claude-code:orchestrator" }], content: { type: "text", text: "/status" } } })).statusCode).toBe(201);
    await s.app.inject({ method: "POST", url: msgs, headers: b.headers(), payload: { kind: "chat", recipients: [{ kind: "agent", id: "openai:advisor" }, { kind: "agent", id: "claude-code:orchestrator" }], content: { type: "text", text: "/tasks" } } });
    const m = (await s.app.inject({ url: msgs, headers: b.headers() })).json().data as { kind: string; content: { text: string } }[];
    const sys = m.filter((x) => x.kind === "system").map((x) => x.content.text);
    expect(sys[0]).toContain("- solo:");
    expect(sys[0]).toContain("runs 3 at once");
    expect(sys[1]).toBe("No tasks yet.");
    expect(called).toBe(0);
  });
});
