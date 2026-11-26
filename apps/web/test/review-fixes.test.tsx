import type { Observed } from "@aicommander/contracts";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRoutes } from "../src/App";
import { AuthProvider } from "../src/auth/AuthContext";
import { useObserved } from "../src/lib/hooks";
import { FakeEventSource, owner } from "./fixtures";

const now = "2026-11-26T10:00:00.000Z";
const obs = <T,>(data: T): Observed<T> => ({ data, source: "filestore", observedAt: now, freshness: "fresh", confidence: "verified", capability: "supported", errors: [] });
const json = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });

afterEach(() => vi.unstubAllGlobals());

describe("useObserved", () => {
  it("never returns the previous resource's data after deps change", async () => {
    const resolvers = new Map<string, (v: Observed<string>) => void>();
    const fetcher = (id: string) => () => new Promise<Observed<string>>((r) => resolvers.set(id, r));
    const { result, rerender } = renderHook(({ id }) => useObserved(fetcher(id), [id])[0], { initialProps: { id: "a" } });
    await act(async () => resolvers.get("a")!(obs("data-a")));
    expect(result.current.data).toBe("data-a");
    rerender({ id: "b" });
    // Same render as the change: must already be loading, not "data-a".
    expect(result.current.state).toBe("loading");
    expect(result.current.data).toBeUndefined();
    await act(async () => resolvers.get("b")!(obs("data-b")));
    expect(result.current.data).toBe("data-b");
  });

  it("ignores a late response for the previous resource", async () => {
    const resolvers = new Map<string, (v: Observed<string>) => void>();
    const fetcher = (id: string) => () => new Promise<Observed<string>>((r) => resolvers.set(id, r));
    const { result, rerender } = renderHook(({ id }) => useObserved(fetcher(id), [id])[0], { initialProps: { id: "a" } });
    rerender({ id: "b" });
    await act(async () => resolvers.get("a")!(obs("late-a")));
    expect(result.current.state).toBe("loading");
  });
});

describe("sign-out", () => {
  let logoutStatus: number;
  beforeEach(() => {
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const p = new URL(url, "http://x").pathname;
      if (p === "/api/auth/me") return json(200, { actor: owner, csrfToken: "c".repeat(32), expiresAt: now });
      if (p === "/api/auth/logout") return logoutStatus === 204 ? json(204, undefined) : json(logoutStatus, { error: { code: "unavailable", message: "Server error.", retryable: true } });
      if (p === "/api/projects") return json(200, obs([]));
      return json(404, { error: { code: "not_found", message: "no", retryable: false } });
    }));
  });

  function renderApp() {
    return render(<AuthProvider><MemoryRouter initialEntries={["/projects"]}><AppRoutes /></MemoryRouter></AuthProvider>);
  }

  it("stays signed in and offers a retry when the server does not confirm", async () => {
    logoutStatus = 503;
    const user = userEvent.setup();
    renderApp();
    await screen.findByRole("heading", { name: "Projects", level: 1 });
    await user.click(screen.getAllByRole("button", { name: /Sign out/ })[0]!);
    expect(await screen.findByText(/Sign-out failed, you are still signed in/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Projects", level: 1 })).toBeTruthy();
    logoutStatus = 204;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy());
  });
});

describe("Project Brain re-import", () => {
  it("refetches the open document, not only the index", async () => {
    let version = 1;
    const meta = { id: "d" + "a".repeat(24), path: "CLAUDE.md", kind: "root-instructions", sourceSha256: "a".repeat(64), storedSha256: "a".repeat(64), bytes: 10, redactions: 0, applicability: "unknown" };
    const index = { schemaVersion: 1, source: { kind: "workspace", uri: "/x", commit: null, branch: null }, importedAt: now, importedBy: owner, documents: [meta], skipped: [] };
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      const p = new URL(url, "http://x").pathname;
      if (p === "/api/auth/me") return json(200, { actor: owner, csrfToken: "c".repeat(32), expiresAt: now });
      if (p.endsWith("/brain/import") && init.method === "POST") { version = 2; return json(201, index); }
      if (p.endsWith("/brain")) return json(200, obs(index));
      if (p.endsWith(`/brain/${meta.id}`)) return json(200, obs({ meta, markdown: `Version ${version}` }));
      if (p === "/api/projects") return json(200, obs([]));
      return json(404, { error: { code: "not_found", message: "no", retryable: false } });
    }));
    const user = userEvent.setup();
    render(<AuthProvider><MemoryRouter initialEntries={[`/p/prj_x/brain/${meta.id}`]}><AppRoutes /></MemoryRouter></AuthProvider>);
    await screen.findByText("Version 1");
    await user.click(await screen.findByRole("button", { name: /Re-import/ }));
    expect(await screen.findByText("Version 2")).toBeTruthy();
  });
});
