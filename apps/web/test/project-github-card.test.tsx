import type { Observed } from "@aicommander/contracts";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../src/auth/AuthContext";
import { normalizeRepo, ProjectGitHubCard } from "../src/components/ProjectGitHubCard";
import { FakeEventSource, owner, projectId } from "./fixtures";

const now = "2026-11-27T01:00:00.000Z";
const obs = <T,>(data: T): Observed<T> => ({ data, source: "filestore", observedAt: now, freshness: "fresh", confidence: "verified", capability: "supported", errors: [] });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ACC = "acc_0123456789abcdef";

type Call = { method: string; path: string; search: string; body: unknown };
let calls: Call[];
let view: unknown;

beforeEach(() => {
  calls = [];
  view = { binding: null, effective: { repo: "legacy/source", from: "git-source", account: { id: null, label: "server default", missing: false } }, gitSourceRepos: ["legacy/source"] };
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://x");
      const c: Call = { method: init?.method ?? "GET", path: u.pathname, search: u.search, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(c);
      if (c.path === "/api/auth/me") return json(200, { actor: owner, csrfToken: "c".repeat(32), expiresAt: now });
      if (c.path === `/api/projects/${projectId}/github/binding`) {
        if (c.method === "PUT") {
          const b = c.body as { repo: string; accountId: string | null };
          view = { binding: { repo: b.repo, accountId: b.accountId, updatedAt: now }, effective: { repo: b.repo, from: "binding", account: { id: b.accountId, label: "Work bot", missing: false } }, gitSourceRepos: ["legacy/source"] };
        }
        return json(200, { data: view });
      }
      if (c.path === "/api/accounts")
        return json(200, obs({ storeConfigured: true, accounts: [{ id: ACC, kind: "github-token", label: "Work bot", hasSecret: true, active: false, status: { state: "ok", identity: "work-bot" }, createdAt: now, updatedAt: now }] }));
      if (c.path === "/api/github/repos") return json(200, obs([{ fullName: "work-bot/api", private: true, defaultBranch: "main", description: null, pushedAt: null, htmlUrl: "https://github.com/work-bot/api", openIssues: 0 }]));
      return json(404, { error: { code: "not_found", message: "Route not found.", retryable: false } });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ProjectGitHubCard", () => {
  it("shows the repository in effect and binds a repo with a chosen account", async () => {
    render(
      <AuthProvider>
        <ProjectGitHubCard projectId={projectId} />
      </AuthProvider>,
    );
    expect(await screen.findByText("legacy/source")).toBeTruthy();
    expect(screen.getByText("from the project's git source")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: /Change/ }));
    await userEvent.selectOptions(screen.getByLabelText("GitHub account"), ACC);
    await waitFor(() => expect(calls.some((c) => c.path === "/api/github/repos" && c.search === `?account=${ACC}`)).toBe(true));
    const repo = screen.getByLabelText(/^Repository \(owner\/name/);
    await userEvent.clear(repo);
    await userEvent.type(repo, "not a repo");
    expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);
    await userEvent.clear(repo);
    await userEvent.type(repo, "work-bot/api");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("chosen for this project")).toBeTruthy();
    expect(screen.getByText(/Account: Work bot/)).toBeTruthy();
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ repo: "work-bot/api", accountId: ACC });
  });
});

describe("normalizeRepo", () => {
  it("turns a pasted link or clone URL into owner/name", () => {
    expect(normalizeRepo("https://github.com/imodar/aiCommander")).toBe("imodar/aiCommander");
    expect(normalizeRepo("https://github.com/imodar/aiCommander.git")).toBe("imodar/aiCommander");
    expect(normalizeRepo("git@github.com:imodar/aiCommander.git")).toBe("imodar/aiCommander");
    expect(normalizeRepo("github.com/imodar/aiCommander/tree/main")).toBe("imodar/aiCommander");
    expect(normalizeRepo(" imodar/aiCommander ")).toBe("imodar/aiCommander");
  });
});
