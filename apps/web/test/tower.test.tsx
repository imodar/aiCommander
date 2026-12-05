import { newId, type Observed, type TowerPull, type TowerSnapshot, type TowerTask, type TowerTaskDetail } from "@aicommander/contracts";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRoutes } from "../src/App";
import { AuthProvider } from "../src/auth/AuthContext";
import { navItems } from "../src/components/Shell";
import { FakeEventSource, owner, projectId } from "./fixtures";

const now = new Date().toISOString();
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const obs = <T,>(data: T): Observed<T> => ({ data, source: "filestore", observedAt: now, freshness: "live", confidence: "verified", capability: "supported", errors: [] });
const json = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
const project = (id: string, name: string) => ({ schemaVersion: 1, id, name, slug: name.toLowerCase(), status: "active", sourceRefs: [], createdAt: now, updatedAt: now });
const otherProject = newId("project");
const base = (pid: string) => `/api/tower/projects/${pid}`;

const src = <T,>(value: T | null, source = "github") => ({ value, source, observedAt: now, confidence: (value === null ? "unknown" : "verified") as "unknown" | "verified" });

function task(over: Partial<TowerTask>): TowerTask {
  return {
    id: "T-1",
    title: "Login page",
    path: ".plan/p1/tasks/T-1.md",
    phase: "P1",
    module: "AUTH",
    workPackage: null,
    declared: { status: "todo", comment: null },
    state: "building",
    stateSource: "branch",
    stateConfidence: "inferred",
    stateSince: ago(90),
    conflict: null,
    agent: "glm-1",
    lane: "glm",
    coder: null,
    branch: "feat/t-1",
    dependsOn: [],
    waitingOn: [],
    blockReason: null,
    prs: [],
    lastActivityAt: ago(5),
    ...over,
  };
}

function pull(over: Partial<TowerPull>): TowerPull {
  return {
    number: 10,
    title: "T-2: billing export",
    url: "https://github.com/acme/app/pull/10",
    author: "bot",
    draft: false,
    headRef: "feat/t-2",
    headSha: "abcdef1234",
    baseRef: "main",
    createdAt: ago(600),
    updatedAt: ago(10),
    mergedAt: null,
    closedAt: null,
    task: { id: "T-2", via: "title" },
    phase: "P1",
    module: "BILL",
    state: "ci-running",
    stateSince: ago(20),
    checks: { total: 3, passed: 1, failed: 0, pending: 2, failing: [], running: ["build", "test"] },
    gate: { name: "review-gate", state: "pending", description: "waiting for review" },
    reviews: { approved: [], changesRequested: [], commented: [], requested: ["alice"] },
    mergeable: null,
    mergeableState: null,
    labels: [],
    blockers: [],
    builder: "glm-2",
    activity: null,
    durations: [
      { state: "ci-running", category: "execution", ms: 600_000, open: true },
      { state: "review-pending", category: "waiting-review", ms: 1_200_000, open: false },
    ],
    watchedSince: ago(600),
    detailAt: ago(1),
    ...over,
  };
}

function snapshot(pid: string, repo = "acme/app"): TowerSnapshot {
  const section = { observedAt: ago(2), freshness: "live" as const, error: null };
  return {
    projectId: pid,
    generatedAt: now,
    repo,
    planRef: "integration",
    sections: {
      github: section,
      planning: section,
      agents: section,
      lane: { observedAt: ago(30), freshness: "stale", error: "lane heartbeat file unreadable" },
      incidents: section,
    },
    overview: {
      deadline: src("2027-03-31", "settings"),
      daysLeft: 116,
      phase: src("P1", "roadmap"),
      modules: { total: src(4, "modules"), accepted: src(1, "modules"), partial: src(1, "modules"), notStarted: src(0, "modules"), unknown: src<number>(null, "modules") },
      tasks: { total: 3, byState: { building: 1, blocked: 1, merged: 1 }, conflicts: 1 },
      pulls: { open: 2, ciRunning: 1, mergeReady: null, blocked: 0 },
      agents: { active: 2, total: 3, subagentsRunning: null },
      incidents: { open: 1, needsOwner: 1 },
      forecast: { eta: null, perDay: null, remaining: 2, basis: "merged tasks per day over 14 days", assumptions: ["no new tasks"] },
    },
    modules: [
      { code: "AUTH", name: "Authentication", layer: "core", tasks: 2, merged: 1, open: 1, state: "partial", source: "modules file" },
      { code: "BILL", name: "Billing", layer: null, tasks: 1, merged: 1, open: 0, state: "accepted", source: "modules file" },
    ],
    pulls: [
      pull({}),
      pull({ number: 11, title: "T-3: fix tax", state: "merge-ready", task: { id: "T-3", via: "branch" }, checks: { total: 2, passed: 2, failed: 0, pending: 0, failing: [], running: [] } }),
      pull({ number: 9, title: "T-1: login", state: "merged", mergedAt: ago(100) }),
    ],
    agents: [
      {
        key: "lane/tl", name: "tl", kind: "session", role: "team lead", parent: null, runtime: "claude-code", model: null, account: null, state: "claude-busy", activity: "active", waitReason: null,
        task: "T-1", branch: null, pr: null, startedAt: ago(100), lastHeartbeatAt: ago(1), lastActivityAt: ago(1),
        hooks: { lastEvent: "PreToolUse", lastEventAt: ago(1), subagentsRunning: ["explorer"], subagentsDone: 3, permissionWaiting: null, sessionStartedAt: ago(100) },
        unread: 0, openRequests: 0, communication: null, freshness: "live",
      },
    ],
    lane: {
      name: "glm",
      configured: src<number>(null, "lane config"),
      available: src(3, "lane config"),
      occupied: 2,
      productive: null,
      idle: 1,
      queued: 0,
      rateLimited: src(0, "lane log"),
      alive: true,
      heartbeatAt: ago(1),
      idleReasons: ["no ready task for this lane"],
      readyEligible: 0,
      utilization: {
        samples: [
          { at: ago(30), configured: 4, occupied: 2, queued: 0, alive: true },
          { at: ago(29), configured: 4, occupied: 3, queued: 0, alive: true },
          { at: ago(5), configured: 4, occupied: 1, queued: 0, alive: true },
        ],
        sampleEveryMs: 60_000,
        sampleStepMinutes: 1,
        windowStart: ago(60),
        windowEnd: ago(0),
        windowHours: 1,
        observedMinutes: 3,
        slotMinutesUsed: 6,
        slotMinutesIdle: null,
        slotMinutesIdleWithWork: null,
      },
    },
    incidents: [
      { id: "inc1", rule: "pr-stuck-review", title: "PR #10 waits for review", severity: "high", firstObservedAt: ago(120), lastObservedAt: ago(1), responsible: "owner", needsOwner: true, evidence: [{ source: "github", value: "PR #10 review requested 2h ago" }], action: "Review PR #10" },
    ],
    notObservable: ["Codex sessions outside Commander"],
  };
}

const tasks: TowerTask[] = [
  task({}),
  task({ id: "T-2", title: "Billing export", module: "BILL", state: "blocked", blockReason: "waits for T-1", agent: "glm-2", prs: [10], dependsOn: ["T-1"], waitingOn: ["T-1"], stateSince: null }),
  task({ id: "T-3", title: "Tax fix", module: "BILL", state: "merged", conflict: "file says todo but PR #11 merged", prs: [11] }),
];

const detail: TowerTaskDetail = {
  task: tasks[0]!,
  body: "# Login page\n\nBuild the **login** form.\n\n<script>window.__pwned = true</script>\n\n<img src=x onerror=\"window.__pwned=true\">\n",
  url: "https://github.com/acme/app/blob/integration/.plan/p1/tasks/T-1.md",
  pulls: [],
  evidence: [{ path: ".doc/reviews/T-1-code-review.md", kind: "code-review", date: "2026-12-01", taskId: "T-1", pr: 9, sha: "abcdef1234", url: "https://github.com/acme/app/blob/x" }],
  laneRounds: [],
  history: [{ state: "building", at: ago(90), source: "branch" }],
};

type Call = { method: string; path: string; search: string; body: unknown; signal: AbortSignal | undefined };
let calls: Call[];
let handler: (c: Call) => Response | Promise<Response> | undefined;

beforeEach(() => {
  calls = [];
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://x");
      const c: Call = { method: init?.method ?? "GET", path: u.pathname, search: u.search, body: init?.body ? JSON.parse(String(init.body)) : undefined, signal: init?.signal ?? undefined };
      calls.push(c);
      if (c.path === "/api/auth/me") return json(200, { actor: owner, csrfToken: "c".repeat(32), expiresAt: now });
      if (c.path === "/api/projects") return json(200, obs([project(projectId, "Alpha"), project(otherProject, "Beta")]));
      if (c.path === `/api/projects/${projectId}`) return json(200, obs(project(projectId, "Alpha")));
      if (c.path === `/api/projects/${otherProject}`) return json(200, obs(project(otherProject, "Beta")));
      return (await handler(c)) ?? json(404, { error: { code: "not_found", message: "no", retryable: false } });
    }),
  );
  handler = (c) => {
    if (c.path === base(projectId)) return json(200, snapshot(projectId));
    if (c.path === `${base(projectId)}/tasks`) return json(200, { observedAt: now, planRef: "integration", tasks });
    if (c.path === `${base(projectId)}/tasks/T-1`) return json(200, detail);
    return undefined;
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Jump({ to }: { to: string }) {
  const nav = useNavigate();
  return (
    <button type="button" onClick={() => nav(to)}>
      jump
    </button>
  );
}

function renderAt(path: string, jumpTo?: string) {
  return render(
    <AuthProvider>
      <MemoryRouter initialEntries={[path]}>
        {jumpTo && <Jump to={jumpTo} />}
        <AppRoutes />
      </MemoryRouter>
    </AuthProvider>,
  );
}

const snapCalls = (pid = projectId) => calls.filter((c) => c.path === base(pid)).length;
const ownerStreams = () => FakeEventSource.instances.filter((e) => e.url === "/api/events" && !e.closed);
const kpi = (name: RegExp) => screen.getByRole("button", { name });
const tower = `/p/${projectId}/tower`;

describe("Factory Control Tower", () => {
  it("is in the Workspace navigation next to Live Operations", () => {
    const ws = navItems(projectId).find((g) => g.group === "Workspace")!.items;
    const i = ws.findIndex((x) => x.label === "Control Tower");
    expect(ws[i]).toMatchObject({ to: tower, needsProject: true });
    expect(ws[i - 1]!.label).toBe("Live Operations");
  });

  it("renders the snapshot: repo, plan ref, per-section freshness and errors, modules, incidents", async () => {
    renderAt(tower);
    expect(await screen.findByRole("heading", { name: "Factory Control Tower", level: 1 })).toBeTruthy();
    expect(await screen.findByText("acme/app")).toBeTruthy();
    expect(screen.getByText("integration")).toBeTruthy();
    const sources = screen.getByRole("list", { name: "Sources" });
    expect(within(sources).getByText("STALE")).toBeTruthy();
    expect(within(sources).getByText("lane heartbeat file unreadable")).toBeTruthy();
    expect(screen.getByText("Authentication")).toBeTruthy();
    expect(screen.getByText("PR #10 waits for review")).toBeTruthy();
  });

  it("shows null values as Unknown, never 0, with their source on hover", async () => {
    renderAt(tower);
    await screen.findByText("acme/app");
    const val = (b: HTMLElement) => b.querySelector("[data-kpi-value]")!.textContent;
    expect(val(kpi(/Merge ready/))).toBe("Unknown");
    expect(val(kpi(/Subagents running/))).toBe("Unknown");
    expect(val(kpi(/Forecast ETA/))).toBe("Unknown");
    const unknownModules = kpi(/Modules unknown/);
    expect(val(unknownModules)).toBe("Unknown");
    expect(unknownModules.getAttribute("title")).toContain("source: modules");
    expect(unknownModules.getAttribute("title")).toContain("confidence: unknown");
    // A real zero is still a zero.
    expect(val(kpi(/PRs blocked/))).toBe("0");

    // The lane's configured slots are unknown too.
    await userEvent.setup().click(screen.getByRole("tab", { name: "Agents & lanes" }));
    const slots = await screen.findByLabelText("Lane slots");
    const configured = within(slots).getByText("Configured").nextElementSibling!;
    expect(configured.textContent).toBe("Unknown");
  });

  it("drills from a KPI into the relevant tab with a filter preset", async () => {
    const user = userEvent.setup();
    renderAt(tower);
    await screen.findByText("acme/app");
    await user.click(kpi(/CI running/));
    expect(screen.getByRole("tab", { name: "Pull requests" }).getAttribute("aria-selected")).toBe("true");
    expect((screen.getByLabelText("Filter by PR state") as HTMLSelectElement).value).toBe("ci-running");
    const rows = screen.getAllByTestId("pull-row");
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getByText("#10")).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: "Overview" }));
    await user.click(screen.getByRole("button", { name: "blocked: 1 tasks" }));
    expect(screen.getByRole("tab", { name: "Tasks" }).getAttribute("aria-selected")).toBe("true");
    expect((screen.getByLabelText("Filter by state") as HTMLSelectElement).value).toBe("blocked");
    await waitFor(() => expect(screen.getAllByTestId("task-row")).toHaveLength(1));
    expect(within(screen.getByTestId("task-row")).getByText("T-2")).toBeTruthy();
    expect(within(screen.getByTestId("task-row")).getByText("since before watching")).toBeTruthy();
  });

  it("searches and filters tasks", async () => {
    const user = userEvent.setup();
    renderAt(`${tower}?tab=tasks`);
    await waitFor(() => expect(screen.getAllByTestId("task-row")).toHaveLength(3));
    await user.type(screen.getByLabelText("Search tasks"), "billing");
    await waitFor(() => expect(screen.getAllByTestId("task-row")).toHaveLength(1));
    expect(screen.getByText("Billing export")).toBeTruthy();
    await user.clear(screen.getByLabelText("Search tasks"));
    await user.selectOptions(screen.getByLabelText("Filter by module"), "BILL");
    await waitFor(() => expect(screen.getAllByTestId("task-row")).toHaveLength(2));
    await user.click(screen.getByLabelText("Only conflicts"));
    await waitFor(() => expect(screen.getAllByTestId("task-row")).toHaveLength(1));
    expect(screen.getByText("Tax fix")).toBeTruthy();
    expect(screen.getByRole("img", { name: /Conflict: file says todo/ })).toBeTruthy();
  });

  it("opens a task drawer with sanitized Markdown and an evidence file", async () => {
    handler = ((prev) => (c: Call) => {
      if (c.path === `${base(projectId)}/evidence`)
        return json(200, { path: new URLSearchParams(c.search).get("path"), ref: "integration", url: "https://github.com/acme/app/blob/x", text: "## Review\n\nVerdict: pass\n<script>window.__pwned2 = true</script>", truncated: false, gateLine: { reviewed: "abcdef1", pr: 9, task: "T-1", verdict: "PASS", p0: 0, p1: 1 } });
      return prev(c);
    })(handler);
    const user = userEvent.setup();
    renderAt(`${tower}?tab=tasks`);
    await user.click(await screen.findByRole("button", { name: "T-1" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(calls.some((c) => c.path === `${base(projectId)}/tasks/T-1`)).toBe(true);
    const md = await within(dialog).findByTestId("tower-markdown");
    expect(within(md).getByRole("heading", { name: "Login page" })).toBeTruthy();
    expect(md.querySelector("strong")?.textContent).toBe("login");
    expect(dialog.querySelector("script")).toBeNull();
    expect(dialog.querySelector("img")).toBeNull();
    expect(document.querySelector("[onerror]")).toBeNull();
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();

    await user.click(within(dialog).getByRole("button", { name: ".doc/reviews/T-1-code-review.md" }));
    expect(await within(dialog).findByText("verdict: PASS")).toBeTruthy();
    expect(calls.find((c) => c.path === `${base(projectId)}/evidence`)?.search).toBe(`?path=${encodeURIComponent(".doc/reviews/T-1-code-review.md")}`);
    expect(dialog.querySelector("script")).toBeNull();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("refetches on tower.changed for this project only", async () => {
    renderAt(tower);
    await screen.findByText("acme/app");
    await waitFor(() => expect(ownerStreams().length).toBeGreaterThan(0));
    const before = snapCalls();
    act(() => ownerStreams().forEach((es) => es.emit("tower.changed", { type: "tower.changed", projectId: otherProject })));
    await new Promise((r) => setTimeout(r, 30));
    expect(snapCalls()).toBe(before);
    act(() => ownerStreams().forEach((es) => es.emit("tower.changed", { type: "tower.changed", projectId })));
    await waitFor(() => expect(snapCalls()).toBe(before + 1));
  });

  it("refetches when the owner stream (re)connects and shows it live", async () => {
    renderAt(tower);
    await screen.findByText("acme/app");
    await waitFor(() => expect(ownerStreams().length).toBeGreaterThan(0));
    const before = snapCalls();
    act(() => ownerStreams().forEach((es) => es.emit("ready", {})));
    await waitFor(() => expect(snapCalls()).toBeGreaterThan(before));
    expect(await screen.findByText("Live")).toBeTruthy();
  });

  it("aborts and ignores the previous project's fetch after switching project", async () => {
    let releaseA: (() => void) | undefined;
    handler = (c) => {
      if (c.path === base(projectId))
        return new Promise<Response>((resolve) => {
          releaseA = () => resolve(json(200, snapshot(projectId, "acme/old-project")));
        });
      if (c.path === base(otherProject)) return json(200, snapshot(otherProject, "acme/new-project"));
      return undefined;
    };
    const user = userEvent.setup();
    renderAt(tower, `/p/${otherProject}/tower`);
    await waitFor(() => expect(snapCalls()).toBe(1));
    const aCall = calls.find((c) => c.path === base(projectId))!;
    await user.click(screen.getByRole("button", { name: "jump" }));
    expect(await screen.findByText("acme/new-project")).toBeTruthy();
    expect(aCall.signal?.aborted).toBe(true);
    await act(async () => {
      releaseA?.();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByText("acme/old-project")).toBeNull();
    expect(screen.getByText("acme/new-project")).toBeTruthy();
  });

  it("still renders its heading when the snapshot cannot be loaded", async () => {
    handler = () => json(503, { error: { code: "unavailable", message: "collectors down", retryable: true } });
    renderAt(tower);
    expect(await screen.findByRole("heading", { name: "Factory Control Tower", level: 1 })).toBeTruthy();
    expect(await screen.findByText("collectors down")).toBeTruthy();
  });

  it("validates settings and shows the server's error", async () => {
    const settings = { planRef: null, taskDirs: [".plan/*/tasks"], evidenceDirs: [".doc/reviews"], modulesFile: null, deadline: null, roadmapFile: ".plan/ROADMAP.md", gateNames: ["review-gate"], laneCapacity: null };
    handler = ((prev) => (c: Call) => {
      if (c.path === `${base(projectId)}/settings` && c.method === "GET") return json(200, { settings, effective: { planRef: "main", repo: "acme/app" } });
      if (c.path === `${base(projectId)}/settings` && c.method === "PUT") return json(400, { error: { code: "invalid_input", message: "planRef: branch not found", retryable: false } });
      return prev(c);
    })(handler);
    const user = userEvent.setup();
    renderAt(tower);
    await screen.findByText("acme/app");
    await user.click(screen.getByRole("button", { name: /Settings/ }));
    const dialog = await screen.findByRole("dialog", { name: "Control Tower settings" });
    const deadline = await within(dialog).findByLabelText(/Deadline/);
    await user.type(deadline, "next week");
    await user.click(within(dialog).getByRole("button", { name: "Save settings" }));
    expect(await within(dialog).findByText(/^deadline:/)).toBeTruthy();
    expect(calls.some((c) => c.method === "PUT")).toBe(false);

    await user.clear(deadline);
    await user.type(deadline, "2027-03-31");
    await user.type(within(dialog).getByLabelText(/Plan ref/), "integration");
    await user.click(within(dialog).getByRole("button", { name: "Save settings" }));
    expect(await within(dialog).findByText("planRef: branch not found")).toBeTruthy();
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ ...settings, planRef: "integration", deadline: "2027-03-31" });
  });
});
