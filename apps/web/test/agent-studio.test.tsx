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
    agent: { id: "advisor", name: "Advisor", description: "Talks with you.", roleClass: "advisor", builtIn: true, createdAt: now, updatedAt: now },
    runtime: { providerId: "claude-code", model: null, source: "default" },
    state: { state: "ready", model: "local Claude Code advisor (CLI default model)" },
    placements: [{ projectId: pid as never, projectName: "Demo", sessionId: sid as never, sessionTitle: "Advisor test", sessionStatus: "open", busy: true, binding: { runtime: "claude-advisor", nativeSessionId: "n1", state: "active", boundAt: now }, lastMessage: { at: now, kind: "chat", state: "persisted", preview: "There are 8 packages." }, messagesSent: 2 }],
    lastActiveAt: now,
  },
  {
    agent: { id: "reviewer", name: "Reviewer", description: "", roleClass: "worker", builtIn: false, createdAt: now, updatedAt: now },
    runtime: { providerId: "", model: null, source: "none" },
    state: { state: "not_connected", detail: "Commander does not dispatch work to workers yet." },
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
    if (p === "/api/runtimes") return runtimesStatus === 200 ? json(200, obs(registry)) : json(404, { error: { code: "not_found", message: "Not found.", retryable: false } });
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
    expect(reviewer.getByText("Not connected yet")).toBeTruthy();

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
});
