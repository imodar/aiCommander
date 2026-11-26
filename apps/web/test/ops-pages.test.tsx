import type { Observed } from "@aicommander/contracts";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRoutes } from "../src/App";
import { AuthProvider } from "../src/auth/AuthContext";
import { FakeEventSource, owner, projectId } from "./fixtures";

const now = "2026-11-26T10:00:00.000Z";
const obs = <T,>(data: T): Observed<T> => ({ data, source: "filestore", observedAt: now, freshness: "live", confidence: "verified", capability: "supported", errors: [] });
const json = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
const project = { schemaVersion: 1, id: projectId, name: "Alpha", slug: "alpha", status: "active", sourceRefs: [], createdAt: now, updatedAt: now };

type Call = { method: string; path: string; search: string; body: unknown };
let calls: Call[];
let handler: (c: Call) => Response | undefined;

beforeEach(() => {
  calls = [];
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://x");
    const c: Call = { method: init?.method ?? "GET", path: u.pathname, search: u.search, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    if (c.path === "/api/auth/me") return json(200, { actor: owner, csrfToken: "c".repeat(32), expiresAt: now });
    if (c.path === "/api/projects") return json(200, obs([project]));
    if (c.path === `/api/projects/${projectId}`) return json(200, obs(project));
    return handler(c) ?? json(404, { error: { code: "not_found", message: "no", retryable: false } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const renderAt = (path: string) => render(<AuthProvider><MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter></AuthProvider>);

const recovery = (paused: boolean) => ({
  writePause: { paused, since: paused ? now : null, by: paused ? owner : null, reason: paused ? "drill" : null, covers: ["token writes"], doesNotCover: ["outside runtimes"] },
  storage: { dataRoot: "/data", filesystem: { type: "ext4", trusted: true }, freeBytes: 1e9, totalBytes: 2e9, lock: { pid: 7, hostname: "surface", startedAt: now, generation: 1 }, openedAt: now, startupRecovery: { logsTruncated: 0, projectionsRebuilt: 0, incompleteCreates: 0, tempFilesRemoved: 0 }, quarantinedFiles: 0, projects: 1, sessions: 2, logFiles: 5, logBytes: 4096 },
  lastVerification: null,
  backups: [{ id: "bkp-20261126T100000Z", createdAt: now, createdBy: owner, reason: "manual", projects: 1, sessions: 2, files: 9, totalBytes: 5000, lastCheck: null }],
  policy: { root: "/data-backups", keep: 14, intervalHours: 24, nextScheduledAt: null },
  pendingRestore: null,
  lastRestoreApplied: null,
});

describe("Backup & Recovery", () => {
  it("pauses AI writes with a reason and shows the paused state", async () => {
    let paused = false;
    handler = (c) => {
      if (c.path === "/api/recovery") return json(200, obs(recovery(paused)));
      if (c.path === "/api/recovery/checkpoints") return json(200, obs([]));
      if (c.path === "/api/recovery/write-pause") {
        paused = (c.body as { paused: boolean }).paused;
        return json(200, recovery(paused).writePause);
      }
      return undefined;
    };
    const user = userEvent.setup();
    renderAt("/recovery");
    await user.type(await screen.findByPlaceholderText("e.g. suspicious agent activity"), "drill");
    await user.click(screen.getByRole("button", { name: /Pause all AI write actions/ }));
    await waitFor(() => expect(calls.find((c) => c.path === "/api/recovery/write-pause")?.body).toEqual({ paused: true, reason: "drill" }));
    expect(await screen.findByRole("button", { name: /Resume AI writes/ })).toBeTruthy();
  });

  it("only stages a restore after the backup id is typed", async () => {
    handler = (c) => {
      if (c.path === "/api/recovery") return json(200, obs(recovery(false)));
      if (c.path === "/api/recovery/checkpoints") return json(200, obs([]));
      if (c.path.endsWith("/restore")) return json(200, { dryRun: { backupId: "bkp-20261126T100000Z", at: now, ok: true, checksumsOk: true, filesChecked: 9, projects: 1, sessions: 2, messages: 3, problems: [] }, pending: { schemaVersion: 1, backupId: "bkp-20261126T100000Z", stagedAt: now, stagedBy: owner } });
      return undefined;
    };
    const user = userEvent.setup();
    renderAt("/recovery");
    await user.click(await screen.findByRole("button", { name: "Restore…" }));
    const stage = screen.getByRole("button", { name: "Stage restore" }) as HTMLButtonElement;
    expect(stage.disabled).toBe(true);
    await user.type(screen.getByLabelText("Type the backup id"), "bkp-20261126T100000Z");
    expect(stage.disabled).toBe(false);
    await user.click(stage);
    await waitFor(() => expect(calls.find((c) => c.path.endsWith("/restore"))?.body).toEqual({ confirm: "bkp-20261126T100000Z" }));
  });
});

describe("Security & Audit", () => {
  it("shows alerts and audit entries and filters by source", async () => {
    handler = (c) => {
      if (c.path === "/api/security/alerts") return json(200, obs([{ id: "auth.failed", severity: "warning", title: "3 failed sign-ins in the last 24 hours", detail: "From 127.0.0.1.", firstAt: now, lastAt: now, count: 3, projectId: null }]));
      if (c.path === "/api/security/principals") return json(200, obs([{ actor: owner, via: "cookie", scopes: ["read", "write", "admin"], projects: "*", lastSeenAt: now, note: null }]));
      if (c.path === "/api/audit") return json(200, obs({ entries: [{ id: "sec_1", at: now, source: "security", type: "auth.sign_in", outcome: "succeeded", actor: owner, projectId: null, sessionId: null, stream: null, seq: null, correlationId: null, summary: "Owner signed in" }], nextBefore: null, matched: 1 }));
      return undefined;
    };
    const user = userEvent.setup();
    renderAt("/security");
    expect(await screen.findByText("3 failed sign-ins in the last 24 hours")).toBeTruthy();
    expect(await screen.findByText("Owner signed in")).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Source"), "security");
    await waitFor(() => expect(calls.some((c) => c.path === "/api/audit" && c.search.includes("source=security"))).toBe(true));
  });
});

describe("Endpoints", () => {
  it("adds an endpoint with its declared dependencies", async () => {
    handler = (c) => {
      if (c.path === `/api/projects/${projectId}/endpoints` && c.method === "GET") return json(200, obs([]));
      if (c.path === `/api/projects/${projectId}/dependencies`) return json(200, obs({ nodes: [], edges: [], impact: [] }));
      if (c.path === `/api/projects/${projectId}/endpoints` && c.method === "POST") return json(201, {});
      return undefined;
    };
    const user = userEvent.setup();
    renderAt(`/p/${projectId}/endpoints`);
    await user.type(await screen.findByPlaceholderText("Preview site"), "Web");
    await user.type(screen.getByPlaceholderText("https://preview.example.com/health"), "http://localhost:3000/");
    await user.type(screen.getByPlaceholderText("main/web, main/postgres"), "main/web");
    await user.type(screen.getByPlaceholderText("Stripe, Cloudflare DNS"), "Stripe");
    await user.click(screen.getByRole("button", { name: /Add endpoint/ }));
    await waitFor(() => expect(calls.find((c) => c.method === "POST" && c.path.endsWith("/endpoints"))?.body).toEqual({
      name: "Web",
      url: "http://localhost:3000/",
      kind: "app",
      dependsOn: [{ kind: "container", ref: "main/web" }, { kind: "external", ref: "Stripe" }],
      probe: true,
    }));
  });
});

describe("Analytics", () => {
  it("renders counted totals and lists what is not observable", async () => {
    handler = (c) =>
      c.path === `/api/projects/${projectId}/analytics`
        ? json(200, obs({
            from: now, to: now, days: 14,
            totals: { events: 9, messages: 4, sessions: 1, sessionsByStatus: { open: 1 }, operations: 0, operationsByOutcome: {}, deliveryFailures: 0 },
            daily: [{ day: "2026-11-26", messages: 4, events: 9, operations: 0, byActorKind: { owner: 3, agent: 1 } }],
            actors: [{ actor: owner, messages: 3, events: 8, lastAt: now }],
            operationDurations: { count: 0, p50Ms: null, p90Ms: null, maxMs: null },
            busiestHourUtc: 10,
            notObservable: ["Wait time for review, CI, approval and capacity"],
          }))
        : undefined;
    renderAt(`/p/${projectId}/analytics`);
    expect(await screen.findByText("Wait time for review, CI, approval and capacity")).toBeTruthy();
    expect(screen.getByText(/median Unknown/)).toBeTruthy();
    expect(calls.some((c) => c.path.endsWith("/analytics") && c.search === "?days=14")).toBe(true);
  });
});
