import type { AgentView, Observed } from "@aicommander/contracts";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentStudio } from "../src/routes/AgentStudio";

const now = "2026-11-26T10:00:00.000Z";
const obs = <T,>(data: T): Observed<T> => ({ data, source: "filestore", observedAt: now, freshness: "live", confidence: "verified", capability: "supported", errors: [] });
const json = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });

const pid = "prj_01M8C9HYFQN0SZBPQ4WMJ87WT5";
const sid = "ses_01M8C9HYGD9MJGCB9MM5TTFRYT";
const team: AgentView[] = [
  {
    agent: { id: "advisor", name: "Advisor", description: "Talks with you.", instructions: "", roleClass: "advisor", builtIn: true, createdAt: now, updatedAt: now },
    runtime: { providerId: "claude-code", model: null, source: "default" },
    state: { state: "ready", model: "local Claude Code advisor (CLI default model)" },
    placements: [{ projectId: pid as never, projectName: "Demo", sessionId: sid as never, sessionTitle: "Advisor test", sessionStatus: "open", busy: true, binding: { runtime: "claude-advisor", nativeSessionId: "n1", state: "active", boundAt: now }, lastMessage: { at: now, kind: "chat", state: "persisted", preview: "There are 8 packages." }, messagesSent: 2 }],
    lastActiveAt: now,
  },
  {
    agent: { id: "reviewer", name: "Reviewer", description: "", instructions: "", roleClass: "worker", builtIn: false, createdAt: now, updatedAt: now },
    runtime: { providerId: "", model: null, source: "none" },
    state: { state: "ready", detail: "The orchestrator can hand this team member work in any project." },
    placements: [],
    lastActiveAt: null,
  },
];
const registry = {
  providers: [
    { id: "claude-code", kind: "cli", label: "Claude Code (CLI)", vendor: "anthropic", auth: "native-login", configured: true, roles: ["advisor", "orchestrator", "worker"], health: { state: "ok" }, models: [{ id: "default", label: "Runtime default" }, { id: "claude-opus-5-5", label: "Opus 5.5" }] },
    { id: "codex", kind: "cli", label: "Codex (CLI)", vendor: "openai", auth: "native-login", configured: true, roles: ["advisor", "worker"], health: { state: "ok" }, models: [{ id: "default", label: "Runtime default" }] },
    { id: "anthropic-api", kind: "api", label: "Anthropic API", vendor: "anthropic", auth: "api-key-ref", configured: false, roles: ["orchestrator", "worker"], health: { state: "unknown" }, models: [] },
  ],
  assignments: {},
};

const projectAgents = {
  importedAt: now,
  commit: "a".repeat(40),
  agents: [
    { roleKey: "pa-1a2b3c4d-reviewer", docId: "d000000000000000000000001", path: ".claude/agents/reviewer.md", name: "reviewer", description: "Reviews every PR", declaredModel: "opus", tools: ["Read", "Grep"], runtime: { providerId: "", model: "opus", source: "file" }, subagent: "reviewer", runnable: true, uses: 2, lastUsed: { at: now, sessionId: sid, sessionTitle: "PR review", preview: "Found 2 issues" } },
  ],
};

let calls: { method: string; path: string; body?: unknown }[];
let runtimesStatus: number;
beforeEach(() => {
  calls = [];
  runtimesStatus = 200;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const p = new URL(url, "http://x").pathname;
    const method = init?.method ?? "GET";
    calls.push({ method, path: p, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (p === "/api/agents" && method === "GET") return json(200, obs(team));
    if (p === "/api/agents/reviewer" && method === "PATCH") return json(200, { ...team[1]!.agent, instructions: "Bugs first." });
    if (p === "/api/runtimes") return runtimesStatus === 200 ? json(200, obs(registry)) : json(404, { error: { code: "not_found", message: "Not found.", retryable: false } });
    if (p === `/api/projects/${pid}/agents`) return json(200, obs(projectAgents));
    if (p.startsWith("/api/runtimes/assignments/pa-") && method === "PUT") return json(200, { providerId: "claude-code", model: "claude-opus-5-5", updatedAt: now });
    if (p === "/api/runtimes/assignments/advisor" && method === "PUT") return json(200, { providerId: "codex", model: null, updatedAt: now });
    return json(404, { error: { code: "not_found", message: "no", retryable: false } });
  }));
});
afterEach(() => vi.unstubAllGlobals());

const renderPage = () => render(<MemoryRouter initialEntries={["/agents"]}><Routes><Route path="/agents" element={<AgentStudio />} /></Routes></MemoryRouter>);

describe("Agent Studio", () => {
  it("shows the team, where each agent works, and switches the advisor's company and model", async () => {
    renderPage();
    const advisor = (await screen.findByRole("heading", { name: "Advisor" })).closest("article")!;
    const card = within(advisor as HTMLElement);
    expect(card.getByText("Working now")).toBeTruthy();
    expect(card.getByText(/Claude Code \(CLI\)/)).toBeTruthy();
    expect(card.getByText("Server default · local Claude Code advisor (CLI default model)")).toBeTruthy();
    expect(card.getByRole("link", { name: "Demo / Advisor test" }).getAttribute("href")).toBe(`/p/${pid}/chat/${sid}`);
    expect(card.getByText(/There are 8 packages\./)).toBeTruthy();

    const reviewer = within((await screen.findByRole("heading", { name: "Reviewer" })).closest("article") as HTMLElement);
    // A team member is a delegate of the orchestrator: ready, on the orchestrator's model unless one is chosen.
    expect(reviewer.getByText("Ready")).toBeTruthy();
    expect(reviewer.getByText("The orchestrator's model")).toBeTruthy();
    await userEvent.type(reviewer.getByRole("textbox", { name: "Instructions for Reviewer" }), "Bugs first.");
    await userEvent.click(reviewer.getByRole("button", { name: "Save instructions" }));
    await waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ path: "/api/agents/reviewer", body: { instructions: "Bugs first." } }));

    await userEvent.click(card.getByRole("button", { name: /Change/ }));
    const form = within(card.getByRole("form", { name: "Change runtime for Advisor" }));
    const [provider] = form.getAllByRole("combobox");
    // Only providers that can be the advisor are offered.
    expect(within(provider!).getAllByRole("option").map((o) => o.textContent)).toEqual(["Claude Code (CLI)", "Codex (CLI)"]);
    await userEvent.selectOptions(provider!, "codex");
    await userEvent.click(form.getByRole("button", { name: /Use this/ }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")).toMatchObject({ path: "/api/runtimes/assignments/advisor", body: { providerId: "codex", model: null } }));
  });

  it("says plainly when the provider registry is not installed, and does not pretend to switch", async () => {
    runtimesStatus = 404;
    renderPage();
    const card = within((await screen.findByRole("heading", { name: "Advisor" })).closest("article") as HTMLElement);
    await userEvent.click(card.getByRole("button", { name: /Change/ }));
    expect(card.getByText(/provider registry is not connected yet \(not installed on this server\)/)).toBeTruthy();
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("inside a project, maps the agents from the project's files and changes one agent's model", async () => {
    render(<MemoryRouter initialEntries={[`/p/${pid}/agents`]}><Routes><Route path="/p/:projectId/agents" element={<AgentStudio />} /></Routes></MemoryRouter>);
    const card = within(await screen.findByRole("article", { name: "Project agent reviewer" }));
    expect(card.getByText("Reviews every PR")).toBeTruthy();
    expect(card.getByText("From the agent file")).toBeTruthy();
    expect(card.getByRole("link", { name: ".claude/agents/reviewer.md" }).getAttribute("href")).toBe(`/p/${pid}/brain/d000000000000000000000001`);
    expect(screen.getByText(/Commander never edits these files/)).toBeTruthy();
    expect(card.getByText("The orchestrator can delegate to it")).toBeTruthy();
    expect(card.getByText("used 2 times")).toBeTruthy();
    expect(card.getByRole("link", { name: "PR review" }).getAttribute("href")).toBe(`/p/${pid}/chat/${sid}`);
    await userEvent.click(card.getByRole("button", { name: /Change/ }));
    const form = within(card.getByRole("form", { name: "Change runtime for reviewer" }));
    const [provider, model] = form.getAllByRole("combobox");
    // Workers can run on any provider that fills the worker role.
    expect(within(provider!).getAllByRole("option").map((o) => o.textContent)).toEqual(["Claude Code (CLI)", "Codex (CLI)", "Anthropic API (not set up on this server)"]);
    await userEvent.selectOptions(model!, "claude-opus-5-5");
    await userEvent.click(form.getByRole("button", { name: /Use this/ }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")).toMatchObject({ path: "/api/runtimes/assignments/pa-1a2b3c4d-reviewer", body: { providerId: "claude-code", model: "claude-opus-5-5" } }));
  });
});
