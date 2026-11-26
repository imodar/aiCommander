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

describe("planned workspaces", () => {
  it("keep their actions disabled and say not connected", async () => {
    handler = (c) => (c.path === `/api/projects/${projectId}` ? json(200, obs(project)) : undefined);
    renderAt(`/recovery`);
    await screen.findByRole("heading", { name: "Backup, Recovery & Emergency Controls", level: 1 });
    expect((screen.getByRole("button", { name: "Create backup" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByText("not connected").length).toBeGreaterThan(0);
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
    await user.type(screen.getByLabelText(/Workspace source on the server/), "/srv/alpha");
    await user.click(screen.getByRole("button", { name: /Create project/ }));
    await user.click(await screen.findByRole("button", { name: "Import instructions" }));
    expect(await screen.findByText(/Imported 1 document, skipped 1, 2 secret values redacted/)).toBeTruthy();
    expect(calls.find((c) => c.path === "/api/projects" && c.method === "POST")?.body).toMatchObject({ slug: "alpha", sourceRefs: [{ kind: "workspace", uri: "/srv/alpha", readOnly: true }] });
  });

  it("stays on the import step with the error when import fails", async () => {
    handler = (c) => {
      if (c.path === "/api/projects" && c.method === "POST") return json(201, project);
      if (c.path.endsWith("/brain/import")) return json(403, { error: { code: "forbidden", message: "Source is outside the import roots.", retryable: false } });
      return undefined;
    };
    const user = userEvent.setup();
    renderAt("/import");
    await user.type(await screen.findByLabelText("Name"), "Alpha");
    await user.type(screen.getByLabelText(/Workspace source on the server/), "/srv/alpha");
    await user.click(screen.getByRole("button", { name: /Create project/ }));
    await user.click(await screen.findByRole("button", { name: "Import instructions" }));
    expect(await screen.findByText(/Import failed: Source is outside the import roots/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry import" })).toBeTruthy();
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
