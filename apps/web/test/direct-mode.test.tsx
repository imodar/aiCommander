import { SCHEMA_VERSION, type Session } from "@aicommander/contracts";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRoutes } from "../src/App";
import { AuthProvider } from "../src/auth/AuthContext";
import { FakeEventSource, owner, projectId, sessionId } from "./fixtures";

// xterm needs a real browser; the terminal itself is covered by the server bridge tests.
vi.mock("../src/components/DirectTerminal", () => ({
  DirectTerminal: (p: { source: string; session: string; watchOnly: boolean }) => (
    <div role="region" aria-label="Fake terminal">{`${p.source}/${p.session}/${p.watchOnly ? "watch" : "type"}`}</div>
  ),
}));

const now = "2026-11-27T10:00:00.000Z";
const session: Session = {
  schemaVersion: SCHEMA_VERSION, id: sessionId, projectId, title: "Planning", status: "open",
  createdBy: owner, participants: [owner], runtimeBindings: [], messageCount: 0, createdAt: now, updatedAt: now,
};
const observed = (data: unknown) => ({ data, source: "filestore", observedAt: now, freshness: "fresh", confidence: "verified", capability: "supported", errors: [] });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let posts: Array<{ url: string; body: Record<string, unknown> }>;

beforeEach(() => {
  localStorage.clear();
  posts = [];
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const p = new URL(url, "http://x").pathname;
    if (init.method === "POST") posts.push({ url: p, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    if (p === "/api/auth/me") return json(200, { actor: owner, csrfToken: "csrf-1", expiresAt: "2026-11-28T00:00:00.000Z" });
    if (p === "/api/projects") return json(200, observed([]));
    if (p === `/api/projects/${projectId}`) return json(200, observed({ id: projectId, name: "plusINTRANET" }));
    if (p === `/api/projects/${projectId}/sessions`) return json(200, observed([session]));
    if (p === `/api/projects/${projectId}/sessions/${sessionId}/messages`) {
      if (init.method !== "POST") return json(200, observed([]));
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return json(201, { schemaVersion: SCHEMA_VERSION, id: body.id, projectId, platformSessionId: sessionId, sender: owner, recipients: body.recipients, kind: "chat", content: body.content, timestamp: now, taskRefs: [], resourceRefs: [], deliveryState: "persisted" });
    }
    if (p === `/api/direct/projects/${projectId}`)
      return json(200, {
        paused: false,
        sources: [
          { id: "commander", label: "Started from Commander", kind: "commander", projectId, state: "ok", sessions: [] },
          { id: "lane1", label: "lane1", kind: "docker", projectId, state: "ok", sessions: [{ name: "orch", attachedClients: 1, createdAt: now, command: "claude", path: "/AI/modar/code/plusINTRANET", claude: true }] },
        ],
      });
    if (p === `/api/direct/projects/${projectId}/channel`) {
      if (init.method !== "POST") return json(200, { members: [], urls: ["http://127.0.0.1:8787/agent-channel/mcp"] });
      return json(201, {
        member: { id: "am_0123456789abcdef", projectId, name: "orch", source: "lane1", session: "orch", createdAt: now },
        token: "acht_TOKEN",
        commands: [{ url: "https://ai.example/agent-channel/mcp", command: 'claude mcp add --scope local --transport http commander https://ai.example/agent-channel/mcp --header "Authorization: Bearer acht_TOKEN"' }],
      });
    }
    if (p === "/api/accounts") return json(200, observed({ storeConfigured: true, accounts: [] }));
    return json(404, { error: { code: "not_found", message: "nope", retryable: false } });
  }));
});
afterEach(() => vi.unstubAllGlobals());

const renderRoom = () =>
  render(
    <AuthProvider>
      <MemoryRouter initialEntries={[`/p/${projectId}/chat/${sessionId}`]}>
        <AppRoutes />
      </MemoryRouter>
    </AuthProvider>,
  );

describe("Command Room modes", () => {
  it("opens in Direct mode: lists the existing orch session and opens its native terminal, with no AI message sent", async () => {
    const user = userEvent.setup();
    renderRoom();
    const modes = await screen.findByRole("radiogroup", { name: "Communication mode" });
    expect(within(modes).getByRole("radio", { name: "Direct" }).getAttribute("aria-checked")).toBe("true");
    const list = await screen.findByRole("complementary", { name: "Native sessions" });
    await within(list).findByText("orch · lane1");
    expect(within(list).getByText("Also open in 1 other terminal")).toBeTruthy();
    await user.click(within(list).getAllByRole("button", { name: "Open" })[0]!);
    expect((await screen.findByRole("region", { name: "Fake terminal" })).textContent).toBe("lane1/orch/type");
    expect(posts.filter((x) => x.url.includes("/messages"))).toEqual([]);
  });

  it("connects orch to the agent channel and shows the one-time claude mcp add command", async () => {
    const user = userEvent.setup();
    renderRoom();
    const list = await screen.findByRole("complementary", { name: "Native sessions" });
    await within(list).findByText("Not connected to the agent channel");
    await user.click(within(list).getByRole("button", { name: "Connect" }));
    await user.click(within(list).getByRole("button", { name: "Create token" }));
    const cmd = await within(list).findByLabelText("Command to connect");
    expect(cmd.textContent).toContain("claude mcp add --scope local --transport http commander https://ai.example/agent-channel/mcp");
    expect(posts.find((x) => x.url.endsWith("/channel"))?.body).toEqual({ source: "lane1", session: "orch", name: "orch" });
    expect(posts.filter((x) => x.url.includes("/messages"))).toEqual([]);
  });

  it("sends to the advisor only in Advisor mode, and to both only in Collaboration mode", async () => {
    const user = userEvent.setup();
    renderRoom();
    const modes = await screen.findByRole("radiogroup", { name: "Communication mode" });
    await user.click(within(modes).getByRole("radio", { name: "Advisor" }));
    await user.type(await screen.findByRole("textbox", { name: "Message" }), "your view?");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await user.click(within(modes).getByRole("radio", { name: "Collaboration" }));
    await user.type(await screen.findByRole("textbox", { name: "Message" }), "build it");
    await user.click(screen.getByRole("button", { name: "Send" }));
    const sent = posts.filter((x) => x.url.endsWith("/messages")).map((x) => (x.body.recipients as Array<{ id: string }>).map((r) => r.id));
    expect(sent).toEqual([["openai:advisor"], ["openai:advisor", "claude-code:orchestrator"]]);
    // The choice is remembered for this project only on this device.
    expect(localStorage.getItem(`aic.mode.${projectId}`)).toBe("collaboration");
  });
});
