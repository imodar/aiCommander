import { SCHEMA_VERSION, type Message, type Session } from "@aicommander/contracts";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRoutes } from "../src/App";
import { AuthProvider } from "../src/auth/AuthContext";
import { advisor, appended, FakeEventSource, message, owner, projectId, sessionId } from "./fixtures";

const now = "2026-11-26T10:00:00.000Z";
let session: Session;
const baseSession: Session = {
  schemaVersion: SCHEMA_VERSION, id: sessionId, projectId, title: "Idle worker investigation", status: "open",
  createdBy: owner, participants: [owner, advisor], runtimeBindings: [], messageCount: 1, createdAt: now, updatedAt: now,
};
const observed = (data: unknown) => ({ data, source: "filestore", observedAt: now, freshness: "fresh", confidence: "verified", capability: "supported", errors: [] });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let posts: { id: string; body: Record<string, unknown>; csrf: string | undefined }[];
let failNextPost: boolean;
let sessionsFail = false;
const existing = message({ sender: advisor, content: { type: "text", text: "GLM workers are idle." }, timestamp: now });

beforeEach(() => {
  // These tests cover the Advisor/Collaboration conversation; Direct (the default) has its own test below.
  localStorage.setItem(`aic.mode.${projectId}`, "advisor");
  session = { ...baseSession };
  posts = [];
  failNextPost = true;
  sessionsFail = false;
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const p = new URL(url, "http://x").pathname;
    if (p === "/api/auth/me") return json(200, { actor: owner, csrfToken: "csrf-123", expiresAt: "2026-11-27T00:00:00.000Z" });
    if (p === "/api/projects") return json(200, observed([]));
    if (p === `/api/projects/${projectId}`) return json(200, observed({ id: projectId, name: "plusINTRANET" }));
    if (p === `/api/projects/${projectId}/sessions`)
      return sessionsFail ? json(503, { error: { code: "unavailable", message: "Store busy.", retryable: true } }) : json(200, observed([session]));
    if (p === `/api/projects/${projectId}/sessions/${sessionId}/messages`) {
      if (init.method !== "POST") return json(200, observed([existing]));
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push({ id: String(body.id), body, csrf: (init.headers as Record<string, string>)["X-CSRF-Token"] });
      if (failNextPost) {
        failNextPost = false;
        throw new TypeError("Failed to fetch");
      }
      const saved: Message = { ...message(), id: body.id as Message["id"], sender: owner, content: body.content as Message["content"], recipients: body.recipients as Message["recipients"], kind: body.kind as Message["kind"] };
      return json(201, saved);
    }
    return json(404, { error: { code: "not_found", message: "nope", retryable: false } });
  }));
});
afterEach(() => vi.unstubAllGlobals());

function renderAt(path: string) {
  return render(
    <AuthProvider>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
      </MemoryRouter>
    </AuthProvider>,
  );
}

describe("Command Room", () => {
  it("loads the conversation, retries a failed send with the same id, and applies live events", async () => {
    const user = userEvent.setup();
    renderAt(`/p/${projectId}/chat/${sessionId}`);
    const convo = await screen.findByRole("region", { name: "Conversation" });
    await within(convo).findByText("GLM workers are idle.");

    await user.selectOptions(screen.getByRole("combobox", { name: "To" }), `agent:${advisor.id}`);
    await user.type(screen.getByRole("textbox", { name: "Message" }), "Inspect the queue");
    await user.click(screen.getByRole("button", { name: "Send" }));

    // First attempt fails at the network: the message is marked unsaved with a Retry.
    await within(convo).findByText(/Not saved/);
    await user.click(within(convo).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(within(convo).getAllByText("Saved")).toHaveLength(2));
    expect(within(convo).queryByText(/Not saved|Sending/)).toBeNull();

    expect(posts).toHaveLength(2);
    expect(posts[0]!.id).toBe(posts[1]!.id); // idempotent retry
    expect(posts[0]!.body).not.toHaveProperty("sender"); // server sets sender
    expect(posts[0]!.body.recipients).toEqual([advisor]);
    expect(posts[0]!.csrf).toBe("csrf-123");
    expect(within(convo).getAllByText("Inspect the queue")).toHaveLength(1);

    // A live event from the advisor arrives over SSE.
    const es = FakeEventSource.instances.find((e) => e.url === `/api/projects/${projectId}/events`)!;
    es.open();
    const reply = message({ sender: advisor, content: { type: "text", text: "Queue has a stale lock." } });
    es.emit("message.appended", appended(reply), "cur-1");
    es.emit("message.appended", appended(reply), "cur-1");
    await waitFor(() => expect(within(convo).getAllByText("Queue has a stale lock.")).toHaveLength(1));

    // Delivery change arrives before the message itself: it must not be lost.
    const early = message({ sender: advisor, content: { type: "text", text: "Early delivery." } });
    // The append is recorded first (lower seq) but its delivery change reaches the client first.
    const earlyAppend = appended(early);
    const earlyDelivered = { ...appended(early), type: "message.delivery_changed", payload: { messageId: early.id, to: "delivered" } };
    expect(earlyDelivered.seq).toBeGreaterThan(earlyAppend.seq);
    es.emit("message.delivery_changed", earlyDelivered, "cur-2");
    es.emit("message.appended", earlyAppend, "cur-3");
    const card = (await within(convo).findByText("Early delivery.")).closest("article")!;
    expect(within(card as HTMLElement).getByText("Delivered")).toBeTruthy();
  });

  it("a failed session-list refresh keeps the conversation and the unsent composer text", async () => {
    const user = userEvent.setup();
    renderAt(`/p/${projectId}/chat/${sessionId}`);
    const convo = await screen.findByRole("region", { name: "Conversation" });
    await within(convo).findByText("GLM workers are idle.");
    await user.type(screen.getByRole("textbox", { name: "Message" }), "half-written instruction");
    sessionsFail = true;
    const es = FakeEventSource.instances.find((x) => x.url.endsWith(`/projects/${projectId}/events`))!;
    es.open();
    es.fail(false); // stream hiccup, then back: the page refetches
    es.open();
    expect(await screen.findByText(/Could not refresh sessions/)).toBeTruthy();
    expect(within(convo).getByText("GLM workers are idle.")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("half-written instruction");
  });

  it("paused sessions accept messages with a notice; archived ones refuse new messages", async () => {
    session = { ...baseSession, status: "paused" };
    const { unmount } = renderAt(`/p/${projectId}/chat/${sessionId}`);
    expect(await screen.findByText(/no new work is dispatched/)).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Message" })).toBeTruthy();
    unmount();
    session = { ...baseSession, status: "archived" };
    renderAt(`/p/${projectId}/chat/${sessionId}`);
    expect(await screen.findByText(/This session is archived/)).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
  });

  it("shows disconnected state instead of fake data when the backend is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    renderAt(`/p/${projectId}/chat`);
    expect(await screen.findByText("Control plane disconnected")).toBeTruthy();
  });

  it("redirects to sign-in when there is no session", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(401, { error: { code: "unauthorized", message: "no", retryable: false } })));
    renderAt(`/p/${projectId}/chat`);
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
  });
});
