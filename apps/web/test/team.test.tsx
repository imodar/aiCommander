import type { Observed } from "@aicommander/contracts";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRoutes } from "../src/App";
import { AuthProvider } from "../src/auth/AuthContext";
import { buildTree } from "../src/components/Team";
import { agentFolder } from "../src/routes/AgentStudio";
import { FakeEventSource, owner, projectId } from "./fixtures";

const now = "2026-11-27T06:00:00.000Z";
const obs = <T,>(data: T): Observed<T> => ({ data, source: "filestore", observedAt: now, freshness: "fresh", confidence: "verified", capability: "supported", errors: [] });
const json = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
const notFound = () => json(404, { error: { code: "not_found", message: "Route not found.", retryable: false } });
const project = { schemaVersion: 1, id: projectId, name: "Plus", slug: "plus", status: "active", sourceRefs: [], createdAt: now, updatedAt: now };

type Call = { method: string; path: string; body: unknown };
let calls: Call[];
let handler: (c: Call) => Response | undefined;

beforeEach(() => {
  calls = [];
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const c: Call = { method: init?.method ?? "GET", path: new URL(url, "http://x").pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    if (c.path === "/api/auth/me") return json(200, { actor: owner, csrfToken: "c".repeat(32), expiresAt: now });
    return handler(c) ?? notFound();
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const renderAt = (path: string) => render(<AuthProvider><MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter></AuthProvider>);

const teamView = (mode: string | null, needsChoice: boolean) => ({
  agents: { mode, effective: mode ?? "legacy", projectAgentsFound: 3, centralAgents: 2, needsChoice },
  members: [{ name: "claude-a", accountId: "system-claude", model: null, role: "backend", parallel: 2, account: { label: "This machine's Claude sign-in", kind: "claude-cli", state: "ok" }, usable: true, open: 1 }],
  workLocation: "local",
});

const agent = (name: string, path: string) => ({ roleKey: `pa-1234abcd-${name}`, docId: `d${name}`, path, name, description: `${name} agent`, declaredModel: "sonnet", tools: [], runtime: { providerId: "", model: "sonnet", source: "file" }, subagent: name, runnable: true, uses: 0, lastUsed: null });

describe("agent trees", () => {
  it("groups agent files by the folders around .claude/agents", () => {
    expect(agentFolder(".claude/agents/lead.md")).toEqual([]);
    expect(agentFolder(".claude/agents/backend/db.md")).toEqual(["backend"]);
    expect(agentFolder("modules/hr/.claude/agents/lead.md")).toEqual(["modules", "hr"]);
    const t = buildTree([{ p: ["a"] }, { p: [] }, { p: ["a", "b"] }], (x) => x.p);
    expect(t.items).toHaveLength(1);
    expect(t.folders.get("a")!.items).toHaveLength(1);
    expect(t.folders.get("a")!.folders.get("b")!.items).toHaveLength(1);
  });
});

describe("Agent Studio in a project", () => {
  it("asks central or project when the import found agents, shows the tree, warns on repeated names, and saves the choice", async () => {
    let view = teamView(null, true);
    handler = (c) => {
      if (c.path === "/api/projects") return json(200, obs([project]));
      if (c.path === `/api/projects/${projectId}`) return json(200, obs(project));
      if (c.path === "/api/agents") return json(200, obs([]));
      if (c.path === `/api/projects/${projectId}/team/agents` && c.method === "PUT") return (view = teamView("central", false)), json(200, view);
      if (c.path === `/api/projects/${projectId}/team`) return json(200, obs(view));
      if (c.path === `/api/projects/${projectId}/agents`)
        return json(200, obs({ importedAt: now, commit: null, agents: [agent("lead", ".claude/agents/lead.md"), agent("db", ".claude/agents/backend/db.md"), { ...agent("lead", "modules/hr/.claude/agents/lead.md"), roleKey: "pa-99999999-lead", docId: "dx" }] }));
      if (c.path === "/api/central-agents") return json(200, obs([]));
      return undefined;
    };
    const user = userEvent.setup();
    renderAt(`/p/${projectId}/agents`);
    expect(await screen.findByText(/The project's files define 3 agents/)).toBeTruthy();
    expect(await screen.findByText(/These names appear more than once: lead/)).toBeTruthy();
    expect(screen.getByText("backend")).toBeTruthy();
    expect(screen.getByText("modules")).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: /Central agents/ }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT" && c.path.endsWith("/team/agents"))?.body).toEqual({ mode: "central" }));
    await waitFor(() => expect(screen.queryByText(/The project's files define 3 agents/)).toBeNull());
  });
});

describe("Team & tasks", () => {
  it("shows the members and tasks, and assigns a new task to a member", async () => {
    handler = (c) => {
      if (c.path === "/api/projects") return json(200, obs([project]));
      if (c.path === `/api/projects/${projectId}`) return json(200, obs(project));
      if (c.path === `/api/projects/${projectId}/team`) return json(200, obs(teamView("central", false)));
      if (c.path === "/api/accounts") return json(200, obs({ accounts: [], vault: true }));
      if (c.path === `/api/projects/${projectId}/tasks` && c.method === "POST") return json(201, {});
      if (c.path === `/api/projects/${projectId}/tasks`)
        return json(200, obs({ tasks: [{ id: "task_0123456789abcdef", projectId, title: "Backend part", brief: "api/", assignee: "claude-a", state: "done", createdBy: "orchestrator", createdAt: now, result: "claude-a did it", ranAs: { accountLabel: "Main", model: null, access: "read" } }], log: [{ at: now, who: "claude-a", taskId: "task_0123456789abcdef", text: 'finished "Backend part"' }] }));
      return undefined;
    };
    const user = userEvent.setup();
    renderAt(`/p/${projectId}/team`);
    expect((await screen.findAllByText("claude-a")).length).toBeGreaterThan(0);
    expect(await screen.findByText("Backend part")).toBeTruthy();
    expect(screen.getByText('finished "Backend part"')).toBeTruthy();
    await user.type(screen.getByRole("textbox", { name: "New task" }), "Write tests");
    await user.click(screen.getByRole("button", { name: /Assign/ }));
    await waitFor(() => expect(calls.find((c) => c.method === "POST" && c.path.endsWith("/tasks"))?.body).toEqual({ title: "Write tests", brief: "", assignee: "claude-a" }));
    expect(screen.getByText("runs 2 at once")).toBeTruthy();
    expect(screen.getByRole("img", { name: /Orchestrator and 1 member/ })).toBeTruthy();
  });

  it("nests pieces under their task, and sends a finished branch to GitHub or discards it", async () => {
    const lead = "task_0123456789abcdef";
    const work = { branch: "aicommander/task-0123456789abcdef", baseBranch: "main", baseSha: "a".repeat(40), headSha: "b".repeat(40), root: "/r", dir: "/r/.aicommander-work/x", changes: " api.ts | 4 ++--", state: "ready" };
    handler = (c) => {
      if (c.path === "/api/projects") return json(200, obs([project]));
      if (c.path === `/api/projects/${projectId}`) return json(200, obs(project));
      if (c.path === `/api/projects/${projectId}/team`) return json(200, obs(teamView("central", false)));
      if (c.path === "/api/accounts") return json(200, obs({ accounts: [], vault: true }));
      if (c.method === "POST") return json(200, {});
      if (c.path === `/api/projects/${projectId}/tasks`)
        return json(200, obs({ tasks: [
          { id: "task_1111111111111111", projectId, title: "Piece one", brief: "", assignee: "claude-a", state: "done", createdBy: "member", parentId: lead, createdAt: now, work: { ...work, branch: "aicommander/task-1111111111111111", state: "merged" } },
          { id: lead, projectId, title: "Big feature", brief: "", assignee: "claude-a", state: "done", createdBy: "owner", createdAt: now, work },
        ], log: [] }));
      return undefined;
    };
    const user = userEvent.setup();
    renderAt(`/p/${projectId}/team`);
    const pieces = await screen.findByRole("list", { name: "Pieces of Big feature" });
    expect(pieces.textContent).toContain("Piece one");
    expect(pieces.textContent).toContain("merged into its lead's branch");
    expect(screen.getAllByText(/api.ts \| 4/).length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: /Send to GitHub/ }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.path.endsWith(`/tasks/${lead}/publish`))).toBe(true));
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.path.endsWith(`/tasks/${lead}/discard`))).toBe(true));
  });
});
