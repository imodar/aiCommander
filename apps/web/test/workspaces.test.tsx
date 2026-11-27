import type { Observed } from "@aicommander/contracts";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRoutes } from "../src/App";
import { AuthProvider } from "../src/auth/AuthContext";
import { navItems } from "../src/components/Shell";
import { FakeEventSource, owner, projectId, sessionId } from "./fixtures";

const now = "2026-11-26T10:00:00.000Z";
const obs = <T,>(data: T): Observed<T> => ({ data, source: "filestore", observedAt: now, freshness: "fresh", confidence: "verified", capability: "supported", errors: [] });
const json = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
const notFound = () => json(404, { error: { code: "not_found", message: "Route not found.", retryable: false } });

const project = { schemaVersion: 1, id: projectId, name: "Alpha", slug: "alpha", status: "active", sourceRefs: [{ kind: "workspace", uri: "/srv/alpha", readOnly: true }], createdAt: now, updatedAt: now };
const session = (status: string) => ({ schemaVersion: 1, id: sessionId, projectId, title: "Design review", status, createdBy: owner, participants: [], runtimeBindings: [], messageCount: 0, createdAt: now, updatedAt: now });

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

function renderAt(path: string) {
  return render(<AuthProvider><MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter></AuthProvider>);
}

describe("every workspace in the navigation", () => {
  const routes = navItems(projectId).flatMap((g) => g.items.map((i) => i.to));
  it.each(routes)("%s renders a page, not 'Page not found'", async (to) => {
    handler = (c) => (c.path === "/api/projects" ? json(200, obs([project])) : c.path === `/api/projects/${projectId}` ? json(200, obs(project)) : undefined);
    renderAt(to);
    expect((await screen.findAllByRole("heading")).length).toBeGreaterThan(0);
    expect(screen.queryByText("Page not found")).toBeNull();
  });
});

describe("Approval Center", () => {
  const approval = (state: string) => ({
    id: `apr_${"a".repeat(24)}`, projectId, action: "github.merge", target: "github:imodar/aiCommander#12", args: { method: "merge" }, argsHash: "b".repeat(64),
    risk: "high", reason: "Merge the reviewed PR", requestedBy: { kind: "agent", id: "bridge" }, requestedAt: now, expiresAt: "2099-01-01T00:00:00.000Z", state,
  });
  it("approves exactly the shown request (sends its hash) and shows the new state", async () => {
    let state = "pending";
    handler = (c) => {
      if (c.path === `/api/projects/${projectId}`) return json(200, obs(project));
      if (c.path === `/api/projects/${projectId}/approvals` && c.method === "GET") return json(200, obs([approval(state)]));
      if (c.path.endsWith("/decision")) {
        state = "approved";
        return json(200, approval(state));
      }
      return undefined;
    };
    const user = userEvent.setup();
    renderAt(`/p/${projectId}/approvals`);
    await screen.findByRole("heading", { name: "Approval Center", level: 1 });
    expect(await screen.findByText("Merge the reviewed PR")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Approve exactly this/ }));
    await waitFor(() => expect(calls.find((c) => c.path.endsWith("/decision"))?.body).toEqual({ decision: "approve", argsHash: "b".repeat(64) }));
    expect(await screen.findByText("Recent decisions")).toBeTruthy();
  });
});

describe("Sessions", () => {
  it("resumes a paused session through the status endpoint", async () => {
    let status = "paused";
    handler = (c) => {
      if (c.path === `/api/projects/${projectId}/sessions` && c.method === "GET") return json(200, obs([session(status)]));
      if (c.path === `/api/projects/${projectId}/sessions/${sessionId}/status`) {
        status = (c.body as { to: string }).to;
        return json(200, obs(session(status)));
      }
      return undefined;
    };
    const user = userEvent.setup();
    renderAt(`/p/${projectId}/sessions`);
    await user.click(await screen.findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/status") && (c.body as { to: string }).to === "open")).toBe(true));
    expect(await screen.findByRole("button", { name: "Pause" })).toBeTruthy();
  });

  it("asks before archiving and sends the reason", async () => {
    handler = (c) => {
      if (c.path === `/api/projects/${projectId}/sessions` && c.method === "GET") return json(200, obs([session("open")]));
      if (c.path.endsWith("/status")) return json(200, obs(session("archived")));
      return undefined;
    };
    const user = userEvent.setup();
    renderAt(`/p/${projectId}/sessions`);
    await user.click(await screen.findByRole("button", { name: "Archive" }));
    expect(calls.some((c) => c.path.endsWith("/status"))).toBe(false);
    const group = screen.getByRole("group", { name: "Confirm Archive" });
    await user.type(within(group).getByLabelText("Reason (optional)"), "done");
    await user.click(within(group).getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(calls.find((c) => c.path.endsWith("/status"))?.body).toEqual({ to: "archived", reason: "done" }));
  });
});

describe("Import wizard", () => {
  it("creates the project, imports, and reviews real results", async () => {
    let imported = false;
    handler = (c) => {
      if (c.path === "/api/projects" && c.method === "POST") return json(201, project);
      if (c.path === `/api/projects/${projectId}/team/agents` && c.method === "PUT") return json(200, {});
      if (c.path === `/api/projects/${projectId}/brain/import`) {
        imported = true;
        return json(201, {});
      }
      if (c.path === `/api/projects/${projectId}/brain` && imported)
        return json(200, obs({ documents: [{ id: "d1", path: "CLAUDE.md", kind: "root-instructions", redactions: 2, applicability: "unknown" }], skipped: [{ path: "big.md", reason: "too large" }] }));
      return undefined;
    };
    const user = userEvent.setup();
    renderAt("/import");
    await user.type(await screen.findByLabelText("Name"), "Alpha");
    await user.click(screen.getByText(/Advanced: import instructions/));
    await user.type(screen.getByLabelText(/Folder with CLAUDE.md on this machine/), "/srv/alpha");
    await user.click(screen.getByRole("button", { name: /Create project/ }));
    // GitHub, server and folder, then agents, then containers: each can be skipped and set later.
    for (const step of ["Pick the GitHub account", "Choose where the code lives"]) {
      expect(await screen.findByText(new RegExp(step))).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Skip for now" }));
    }
    await user.click(await screen.findByRole("button", { name: /With the central agents/ }));
    expect(await screen.findByText(/Which Docker containers belong/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Skip for now" }));
    await user.click(await screen.findByRole("button", { name: "Import instructions" }));
    expect(await screen.findByText(/Imported 1 document, skipped 1, 2 secret values redacted/)).toBeTruthy();
    expect(calls.find((c) => c.path === "/api/projects" && c.method === "POST")?.body).toMatchObject({ slug: "alpha", sourceRefs: [{ kind: "workspace", uri: "/srv/alpha", readOnly: true }] });
    // The wizard asked "with or without agents" and attached the central ones.
    expect(calls.find((c) => c.path === `/api/projects/${projectId}/team/agents`)?.body).toEqual({ mode: "central" });
  });

  it("stays on the import step with the error when import fails", async () => {
    handler = (c) => {
      if (c.path === "/api/projects" && c.method === "POST") return json(201, project);
      if (c.path.endsWith("/team/agents")) return json(200, {});
      if (c.path.endsWith("/brain/import")) return json(403, { error: { code: "forbidden", message: "Source is outside the import roots.", retryable: false } });
      return undefined;
    };
    const user = userEvent.setup();
    renderAt("/import");
    await user.type(await screen.findByLabelText("Name"), "Alpha");
    await user.click(screen.getByText(/Advanced: import instructions/));
    await user.type(screen.getByLabelText(/Folder with CLAUDE.md on this machine/), "/srv/alpha");
    await user.click(screen.getByRole("button", { name: /Create project/ }));
    // GitHub, server and folder, then agents, then containers: each can be skipped and set later.
    for (const step of ["Pick the GitHub account", "Choose where the code lives"]) {
      expect(await screen.findByText(new RegExp(step))).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Skip for now" }));
    }
    await user.click(await screen.findByRole("button", { name: /With the central agents/ }));
    expect(await screen.findByText(/Which Docker containers belong/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Skip for now" }));
    await user.click(await screen.findByRole("button", { name: "Import instructions" }));
    expect(await screen.findByText(/Import failed: Source is outside the import roots/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry import" })).toBeTruthy();
  });
});

describe("Import wizard: what is already in the folder", () => {
  it("lists the folder's agent files, imports the ticked ones, then asks which agents to use", async () => {
    let imported = false;
    const found = [
      { path: "CLAUDE.md", kind: "root-instructions", bytes: 900, suggested: true, imported: false },
      { path: ".claude/agents/orchestrator.md", kind: "agent", bytes: 3000, suggested: true, imported: false },
      { path: ".claude/agents/team/reviewer.md", kind: "agent", bytes: 2000, suggested: true, imported: false },
      { path: "archive/CLAUDE.md", kind: "root-instructions", bytes: 400, suggested: false, imported: false },
    ];
    const discovery = { state: "ok", detail: "Found 4 steering file(s), 2 of them agent(s).", found, stays: [{ path: ".claude/hooks/", what: "Hooks", files: 5 }, { path: "docs/", what: "Project documents", files: 120 }], worktrees: ["tl-a"], git: { branch: "main", head: "a".repeat(40), local: ["main"], remote: ["origin/main", "origin/record/ops"], records: ["record/ops"], otherOwner: false }, truncated: false, lastImport: null };
    const team = (own: number) => obs({ agents: { mode: null, effective: "central", projectAgentsFound: own, centralAgents: 3, needsChoice: own > 0 }, members: [] });
    handler = (c) => {
      if (c.path === "/api/projects" && c.method === "POST") return json(201, project);
      if (c.path.endsWith("/workspace/discover") && c.method === "GET") return json(200, discovery);
      if (c.path.endsWith("/workspace/discover/import")) {
        imported = true;
        return json(201, { documents: 3, agents: 2, skipped: [], redactions: 0, commit: "a".repeat(40) });
      }
      if (c.path.endsWith("/team") && c.method === "GET") return json(200, team(imported ? 2 : 0));
      return undefined;
    };
    const user = userEvent.setup();
    renderAt("/import");
    await user.type(await screen.findByLabelText("Name"), "Alpha");
    await user.click(screen.getByRole("button", { name: /Create project/ }));
    await user.click(await screen.findByRole("button", { name: "Skip for now" }));
    expect(await screen.findByText(/Found 4 steering file/)).toBeTruthy();
    expect(screen.getByText(/keep this project's access read-only/)).toBeTruthy();
    // The archived copy is listed but not ticked.
    await user.click(screen.getByRole("button", { name: "Import 3 files" }));
    expect(await screen.findByText(/Imported 3 files \(2 agents\)/)).toBeTruthy();
    expect(calls.find((c) => c.path.endsWith("/workspace/discover/import"))?.body).toEqual({ paths: ["CLAUDE.md", ".claude/agents/orchestrator.md", ".claude/agents/team/reviewer.md"] });
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    expect(await screen.findByText(/The project's files define 2 agents/)).toBeTruthy();
  });
});

describe("Connections", () => {
  it("shows the MCP resource as published only when the server publishes it", async () => {
    handler = (c) =>
      c.path === "/.well-known/oauth-protected-resource"
        ? json(200, { resource: "http://127.0.0.1:8787/mcp", authorization_servers: ["http://127.0.0.1:8787"], scopes_supported: ["projects:read"] })
        : undefined;
    renderAt("/connections");
    expect(await screen.findByText("published")).toBeTruthy();
    expect(screen.getByText("projects:read")).toBeTruthy();
    const wk = (vi.mocked(fetch).mock.calls as unknown as [string, RequestInit][]).find(([u]) => u.startsWith("/.well-known/"));
    expect(wk?.[1].credentials).toBe("omit");
  });

  it("says not mounted when the probe fails", async () => {
    handler = () => undefined;
    renderAt("/connections");
    expect(await screen.findByText("not mounted")).toBeTruthy();
  });
});

describe("Overview", () => {
  it("shows pending approvals as Unknown, never zero, when the count is unavailable", async () => {
    handler = (c) => (c.path === "/api/projects" ? json(200, obs([project])) : c.path.endsWith("/sessions") ? json(200, obs([session("open")])) : undefined);
    renderAt("/");
    await screen.findByRole("heading", { name: "Overview", level: 1 });
    const tile = await screen.findByText("Pending approvals");
    expect(await within(tile.parentElement!).findByText("Unknown")).toBeTruthy();
  });

  it("shows the real pending approval count", async () => {
    handler = (c) => (c.path === "/api/projects" ? json(200, obs([project])) : c.path === "/api/approvals/summary" ? json(200, obs({ pending: 3, byProject: { [projectId]: 3 } })) : c.path.endsWith("/sessions") ? json(200, obs([session("open")])) : undefined);
    renderAt("/");
    const tile = await screen.findByText("Pending approvals");
    expect(await within(tile.parentElement!).findByText("3")).toBeTruthy();
  });
});

describe("Accounts & Keys", () => {
  const acc = (over: Record<string, unknown>) => ({ hasSecret: false, status: { state: "unknown" }, createdAt: now, updatedAt: now, ...over });
  it("adds a GitHub token once, clears the field, and never shows it back", async () => {
    const accounts: unknown[] = [acc({ id: "system-claude", kind: "claude-cli", label: "This machine's Claude sign-in", profile: "system" })];
    handler = (c) => {
      if (c.path === "/api/accounts" && c.method === "GET") return json(200, obs({ storeConfigured: true, accounts }));
      if (c.path === "/api/accounts" && c.method === "POST") {
        const a = acc({ id: "acc_0123456789abcdef", kind: "github-token", label: (c.body as { label: string }).label, hasSecret: true, active: true, status: { state: "ok", identity: "modar-bot" } });
        accounts.push(a);
        return json(201, a);
      }
      return undefined;
    };
    const user = userEvent.setup();
    renderAt("/accounts");
    await screen.findByRole("heading", { name: "Accounts & Keys", level: 1 });
    const gh = (await screen.findByRole("heading", { name: "GitHub" })).closest("section")!;
    await user.type(within(gh as HTMLElement).getByLabelText("Name"), "modar-bot");
    const field = within(gh as HTMLElement).getByLabelText("GitHub token") as HTMLInputElement;
    expect(field.type).toBe("password");
    await user.type(field, "ghp_secretValue123456");
    await user.click(within(gh as HTMLElement).getByRole("button", { name: /Verify and save/ }));
    await waitFor(() => expect(calls.find((c) => c.method === "POST" && c.path === "/api/accounts")?.body).toEqual({ kind: "github-token", label: "modar-bot", secret: "ghp_secretValue123456" }));
    expect(await screen.findByText("used for GitHub views")).toBeTruthy();
    expect(field.value).toBe("");
    expect(document.body.textContent).not.toContain("ghp_secretValue123456");
  });

  it("signs a Claude account in through the official URL and passes the pasted code", async () => {
    let flow: Record<string, unknown> | null = null;
    handler = (c) => {
      if (c.path === "/api/accounts" && c.method === "GET") return json(200, obs({ storeConfigured: true, accounts: [acc({ id: "acc_00000000000000aa", kind: "claude-cli", label: "Max (work)", profile: "isolated", status: { state: "signed-out" } })] }));
      if (c.path.endsWith("/login") && c.method === "POST") {
        flow = { accountId: "acc_00000000000000aa", state: "waiting", url: "https://claude.ai/oauth/authorize?x=1", acceptsCode: true, startedAt: now };
        return json(200, flow);
      }
      if (c.path.endsWith("/login") && c.method === "GET") return json(200, { flow });
      if (c.path.endsWith("/login/code")) return json(200, flow);
      return undefined;
    };
    const user = userEvent.setup();
    renderAt("/accounts");
    await user.click(await screen.findByRole("button", { name: /Sign in/ }));
    const link = await screen.findByRole("link", { name: "Open claude.ai" });
    expect(link.getAttribute("href")).toBe("https://claude.ai/oauth/authorize?x=1");
    await user.type(screen.getByLabelText(/paste it here/i), "the-code-123");
    await user.click(screen.getByRole("button", { name: "Send code" }));
    await waitFor(() => expect(calls.find((c) => c.path.endsWith("/login/code"))?.body).toEqual({ code: "the-code-123" }));
  });

  it("explains a missing secret store and disables adding", async () => {
    handler = (c) => (c.path === "/api/accounts" ? json(200, obs({ storeConfigured: false, accounts: [] })) : undefined);
    renderAt("/accounts");
    expect(await screen.findByText("Secret store not set up")).toBeTruthy();
    for (const b of screen.getAllByRole("button", { name: /Verify and save|Add account/ })) expect((b as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("MCP servers on Connections", () => {
  it("adds an http server with secret headers and tests it", async () => {
    const servers: Array<Record<string, unknown>> = [];
    handler = (c) => {
      if (c.path === "/api/mcp-servers" && c.method === "GET") return json(200, obs({ storeConfigured: true, allowedCommands: [], servers }));
      if (c.path === "/api/mcp-servers" && c.method === "POST") {
        const s = { id: "mcp_0123456789abcdef", name: "docs", transport: "http", url: "https://mcp.example.com/mcp", headerNames: ["Authorization"], envNames: [], enabled: true, roles: [], status: { state: "unknown", detail: "not tested yet" }, createdAt: now, updatedAt: now };
        servers.push(s);
        return json(201, s);
      }
      if (c.path.endsWith("/test")) {
        servers[0] = { ...servers[0], status: { state: "ok", detail: "initialize answered, 2 tools", tools: ["search", "fetch"], checkedAt: now } };
        return json(200, servers[0]);
      }
      return undefined;
    };
    const user = userEvent.setup();
    renderAt("/connections");
    await screen.findByRole("heading", { name: /MCP servers for agents/ });
    await user.type(await screen.findByLabelText("Name"), "docs");
    await user.type(screen.getByLabelText("URL"), "https://mcp.example.com/mcp");
    await user.type(screen.getByLabelText(/Secret headers/), "Authorization: Bearer abc123");
    await user.click(screen.getByRole("button", { name: /Add MCP server/ }));
    await waitFor(() => expect(calls.find((c) => c.method === "POST" && c.path === "/api/mcp-servers")?.body).toEqual({ name: "docs", transport: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer abc123" } }));
    await user.click(await screen.findByRole("button", { name: /^Test$/ }));
    expect(await screen.findByText("search")).toBeTruthy();
    expect(document.body.textContent).not.toContain("Bearer abc123");
  });
});

describe("GitHub writes through approvals (web)", () => {
  it("runs an approved GitHub action once from the Approval Center and shows the result", async () => {
    let a: Record<string, unknown> = {
      id: `apr_${"c".repeat(24)}`, projectId, action: "github.pr.merge", target: "github:imodar/aiCommander#12", args: { method: "squash" }, argsHash: "d".repeat(64), revision: "e".repeat(40),
      risk: "high", reason: "Merge #12", requestedBy: owner, requestedAt: now, expiresAt: "2099-01-01T00:00:00.000Z", state: "approved",
    };
    handler = (c) => {
      if (c.path === `/api/projects/${projectId}`) return json(200, obs(project));
      if (c.path === `/api/projects/${projectId}/approvals` && c.method === "GET") return json(200, obs([a]));
      if (c.path.endsWith("/execute")) {
        a = { ...a, state: "consumed", outcome: "succeeded", outcomeDetail: "merged as dddddddddddd" };
        return json(200, { approval: a, outcome: "succeeded", detail: "merged as dddddddddddd" });
      }
      return undefined;
    };
    const user = userEvent.setup();
    renderAt(`/p/${projectId}/approvals`);
    await user.click(await screen.findByRole("button", { name: /Run on GitHub now/ }));
    await waitFor(() => expect(calls.filter((c) => c.path.endsWith("/execute"))).toHaveLength(1));
    expect((await screen.findAllByText(/merged as dddddddddddd/)).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Run on GitHub now/ })).toBeNull();
  });

  it("requests a merge of the exact head from the repository panel without writing anything", async () => {
    const ghProject = { ...project, sourceRefs: [{ kind: "git", uri: "https://github.com/imodar/aiCommander", readOnly: true }] };
    const pull = { number: 12, title: "Add things", author: "modar-bot", draft: false, headRef: "feat/x", headSha: "f".repeat(40), baseRef: "main", updatedAt: now, htmlUrl: "https://github.com/imodar/aiCommander/pull/12" };
    handler = (c) => {
      if (c.path === `/api/projects/${projectId}`) return json(200, obs(ghProject));
      if (c.path === `/api/projects/${projectId}/github`) return json(200, { ...obs({ repo: { fullName: "imodar/aiCommander", private: true, defaultBranch: "main", description: null, pushedAt: now, htmlUrl: "https://github.com/imodar/aiCommander", openIssues: 0 }, pulls: [pull], defaultBranchChecks: null }), source: "adapter:github" });
      if (c.path === `/api/projects/${projectId}/approvals` && c.method === "POST") return json(201, { id: `apr_${"1".repeat(24)}` });
      return undefined;
    };
    const user = userEvent.setup();
    renderAt(`/p/${projectId}/ops`);
    await user.click(await screen.findByRole("button", { name: /Request merge/ }));
    await user.click(screen.getByRole("button", { name: "Send for approval" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "POST" && c.path.endsWith("/approvals"))?.body).toEqual({
        action: "github.pr.merge", target: "github:imodar/aiCommander#12", args: { method: "squash" }, revision: "f".repeat(40), risk: "high", reason: "Merge #12 (Add things) with squash",
      }),
    );
    expect(await screen.findByText(/Sent to the/)).toBeTruthy();
    expect(calls.some((c) => c.path.endsWith("/execute"))).toBe(false);
  });
});
