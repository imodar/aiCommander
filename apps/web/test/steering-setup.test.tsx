import type { Observed, SteeringDoc, SteeringView, WorkspaceView } from "@aicommander/contracts";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navItems } from "../src/components/Shell";
import { ProjectSetup } from "../src/routes/ProjectSetup";
import { Steering } from "../src/routes/Steering";

const now = "2026-11-27T00:00:00.000Z";
const epoch = "1970-01-01T00:00:00.000Z";
const obs = <T,>(data: T): Observed<T> => ({ data, source: "filestore", observedAt: now, freshness: "live", confidence: "verified", capability: "supported", errors: [] });
const json = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
const pid = "prj_01M8C9HYFQN0SZBPQ4WMJ87WT5";

let calls: { method: string; path: string; body?: any }[];
let steering: SteeringView;
let docs: Record<string, SteeringDoc>;
let workspace: WorkspaceView;
let conflict: boolean;
let containers: any;

beforeEach(() => {
  calls = [];
  conflict = false;
  containers = {
    sources: [{ source: "ssh:prod", kind: "ssh", displayName: "Production", ok: true, detail: "3 container(s), read with docker ps over ssh." }],
    containers: [
      { source: "ssh:prod", name: "shop-web-1", image: "acme/shop", state: "running", status: "Up", composeProject: "shop", composeService: "web", linked: null, hints: ["Its Compose files are inside this project's folder (/srv/shop)"], score: 95 },
      { source: "ssh:prod", name: "shop-db-1", image: "postgres:16", state: "running", status: "Up", composeProject: "shop", composeService: "db", linked: null, hints: ["Its Compose files are inside this project's folder (/srv/shop)"], score: 95 },
      { source: "ssh:prod", name: "blog", image: "wordpress", state: "exited", status: "Exited", composeProject: null, composeService: null, linked: null, hints: [], score: 0 },
    ],
    links: [],
    updatedAt: null,
  };
  docs = {
    memory: { meta: { id: "memory", title: "Project memory", kind: "memory", shareWithAgents: true, builtIn: true, bytes: 0, createdAt: epoch, updatedAt: epoch, updatedBy: "" }, markdown: "" },
    "agent-notes": { meta: { id: "agent-notes", title: "Agent notes", kind: "memory", shareWithAgents: true, builtIn: true, bytes: 40, createdAt: now, updatedAt: now, updatedBy: "advisor" }, markdown: "- 2026-11-27 advisor: Staging is slow.\n" },
  };
  steering = { documents: Object.values(docs).map((d) => d.meta), agentContext: { chars: 180, documents: 1, fingerprint: "abc", truncated: false, text: "[Commander project steering]\n## Agent notes\n- 2026-11-27 advisor: Staging is slow.\n[End of project steering.]\n\n" } };
  workspace = { workspace: null, effective: { source: "server-default", summary: "Server default folder: /srv/default", access: "read" }, writesEnabled: false, localRoots: ["/home/modar/code"] };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const p = new URL(url, "http://x").pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: p, ...(body ? { body } : {}) });
    const base = `/api/projects/${pid}`;
    if (p === `${base}/steering` && method === "GET") return json(200, obs(steering));
    if (p === `${base}/steering` && method === "POST") {
      const doc: SteeringDoc = { meta: { id: "release-plan", title: body.title, kind: body.kind, shareWithAgents: false, builtIn: false, bytes: 0, createdAt: now, updatedAt: now, updatedBy: "Modar" }, markdown: "" };
      docs[doc.meta.id] = doc;
      steering = { ...steering, documents: [...steering.documents, doc.meta] };
      return json(201, doc);
    }
    const m = new RegExp(`^${base}/steering/([a-z0-9-]+)$`).exec(p);
    if (m && method === "GET") return docs[m[1]!] ? json(200, obs(docs[m[1]!])) : json(404, { error: { code: "not_found", message: "steering document not found", retryable: false } });
    if (m && method === "PUT") {
      if (conflict) return json(409, { error: { code: "conflict", message: "this document changed since you opened it; reload it before saving", retryable: false } });
      const d = docs[m[1]!]!;
      docs[m[1]!] = { meta: { ...d.meta, ...(body.shareWithAgents !== undefined ? { shareWithAgents: body.shareWithAgents } : {}), bytes: (body.markdown ?? d.markdown).length, updatedAt: "2026-11-27T00:01:00.000Z", updatedBy: "Modar" }, markdown: body.markdown ?? d.markdown };
      return json(200, docs[m[1]!]);
    }
    if (m && method === "DELETE") return json(204, undefined);
    if (p === `${base}/workspace` && method === "GET") return json(200, obs(workspace));
    if (p === `${base}/workspace` && method === "PUT") {
      if (body.location.kind === "local" && !String(body.location.path).startsWith("/home/modar/code")) return json(400, { error: { code: "invalid_input", message: "cannot use that folder: the folder is outside the folders this server allows", retryable: false } });
      workspace = { ...workspace, workspace: { version: 1, location: body.location, access: body.access, allowedCommands: body.allowedCommands, ...(body.existingSession ? { existingSession: body.existingSession } : {}), updatedAt: now, updatedBy: "Modar" }, effective: { source: "project", summary: body.location.kind === "ssh" ? `Folder on ${body.location.destination}: ${body.location.path}` : `Folder on this machine: ${body.location.path}`, access: body.access } };
      return json(200, workspace);
    }
    if (p === `${base}/workspace/test`) return json(200, { ok: false, checkedAt: now, steps: [{ name: "Connection", ok: true, detail: "Connected to deploy@app-1 with this machine's ssh key." }, { name: "Folder", ok: true, detail: "/srv/app exists on the server." }, { name: "Claude Code", ok: false, detail: "claude was not found on the server." }] });
    if (p === `${base}/github/binding`) return json(200, { data: { binding: null, effective: null, gitSourceRepos: [] } });
    if (p === "/api/accounts") return json(200, obs({ accounts: [], secretStore: false }));
    if (p === `${base}/workspace/code` && method === "GET") return json(200, { state: "empty", detail: "The folder is empty. Clone acme/shop into it.", repo: "acme/shop", git: null, canClone: true, canPull: false });
    if (p === `${base}/workspace/code` && method === "POST") return json(200, { ok: true, output: "Cloned acme/shop with ssh.", status: { state: "git", detail: "A clean checkout on main at abc1234.", repo: "acme/shop", git: { origin: "git@github.com:acme/shop.git", matchesRepo: true, branch: "main", head: "abc1234def", changes: 0 }, canClone: false, canPull: true } });
    if (p === `${base}/containers` && method === "GET") return json(200, containers);
    if (p === `${base}/containers` && method === "PUT") {
      containers = { ...containers, links: body.links, containers: containers.containers.map((c: any) => ({ ...c, linked: body.links.some((l: any) => l.kind === "stack" && l.name === c.composeProject) ? "stack" : null })) };
      return json(200, containers);
    }
    if (p === "/api/servers/ssh") return json(200, { servers: [{ id: "prod", displayName: "Production", destination: "deploy@10.0.0.5", port: 2222, createdAt: now }], publicKey: null, publicKeyPath: "/x/.ssh/id_ed25519.pub" });
    if (p === "/api/servers/browse") {
      if (!body.path) return json(200, { path: null, parent: null, roots: ["/srv"], isGit: false, empty: false, entries: [], truncated: false });
      return json(200, { path: body.path, parent: body.path === "/srv" ? null : "/srv", roots: ["/srv"], isGit: false, empty: body.path !== "/srv", entries: body.path === "/srv" ? [{ name: "shop", git: false }] : [], truncated: false });
    }
    return json(404, { error: { code: "not_found", message: `no route ${p}`, retryable: false } });
  }));
  // The owner event stream is not part of these pages' behaviour.
  vi.stubGlobal("EventSource", class { close() {} addEventListener() {} removeEventListener() {} });
});
afterEach(() => vi.unstubAllGlobals());

const page = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/p/:projectId/steering" element={<Steering />} />
        <Route path="/p/:projectId/steering/:docId" element={<Steering />} />
        <Route path="/p/:projectId/setup" element={<ProjectSetup />} />
      </Routes>
    </MemoryRouter>,
  );

describe("navigation", () => {
  it("offers Project setup and Steering for a project", () => {
    const all = navItems(pid).flatMap((g) => g.items);
    expect(all.find((i) => i.label === "Project setup")).toMatchObject({ to: `/p/${pid}/setup`, needsProject: true });
    expect(all.find((i) => i.label === "Steering")).toMatchObject({ to: `/p/${pid}/steering`, needsProject: true });
  });
});

describe("Steering", () => {
  it("lists the project's operational files and says they stay in Commander", async () => {
    page(`/p/${pid}/steering`);
    expect(await screen.findByRole("link", { name: /Project memory/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Agent notes/ }).getAttribute("href")).toBe(`/p/${pid}/steering/agent-notes`);
    expect(screen.getByText(/Nothing here is written to the project's code or its server/)).toBeTruthy();
    expect(screen.getByText(/1 shared document, 180 characters/)).toBeTruthy();
    // The owner can read exactly what the agents are given, not only how long it is.
    expect(screen.getByText("Show the exact text")).toBeTruthy();
    expect(screen.getByTestId("agent-context-text").textContent).toContain("Staging is slow.");
  });

  it("shows no text panel when nothing is shared", async () => {
    steering = { ...steering, agentContext: { chars: 0, documents: 0, fingerprint: null, truncated: false, text: "" } };
    page(`/p/${pid}/steering`);
    expect(await screen.findByText(/Nothing yet\. Write the project memory/)).toBeTruthy();
    expect(screen.queryByText("Show the exact text")).toBeNull();
  });

  it("writes the project memory, and refuses to overwrite a version saved elsewhere", async () => {
    page(`/p/${pid}/steering/memory`);
    const box = await screen.findByRole("textbox", { name: "Document text (Markdown)" });
    const save = screen.getByRole("button", { name: /Save/ });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(box, "Deploy from the release branch.");
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    await userEvent.click(save);
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")).toMatchObject({ path: `/api/projects/${pid}/steering/memory`, body: { markdown: "Deploy from the release branch.", ifUpdatedAt: epoch } }));
    expect(await screen.findByText("Saved")).toBeTruthy();

    // Preview renders the Markdown; nothing is sent.
    await userEvent.click(screen.getByRole("tab", { name: "Preview" }));
    expect(screen.getByText("Deploy from the release branch.").closest("article")).toBeTruthy();
    await userEvent.click(screen.getByRole("tab", { name: "Write" }));

    conflict = true;
    await userEvent.type(screen.getByRole("textbox", { name: "Document text (Markdown)" }), " Always.");
    await userEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("changed since you opened it");
    // The second save carried the version this editor had loaded.
    expect(calls.filter((c) => c.method === "PUT").at(-1)!.body.ifUpdatedAt).toBe("2026-11-27T00:01:00.000Z");
  });

  it("adds a document and opens it; built-in documents cannot be deleted", async () => {
    page(`/p/${pid}/steering/agent-notes`);
    await screen.findByRole("textbox", { name: "Document text (Markdown)" });
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    const form = within(screen.getByRole("form", { name: "New steering document" }));
    await userEvent.type(form.getByRole("textbox"), "Release plan");
    await userEvent.selectOptions(form.getByRole("combobox"), "plan");
    await userEvent.click(form.getByRole("button", { name: /Add/ }));
    await waitFor(() => expect(calls.find((c) => c.method === "POST")).toMatchObject({ body: { title: "Release plan", kind: "plan" } }));
    expect(await screen.findByDisplayValue("Release plan")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete for good" }));
    await waitFor(() => expect(calls.find((c) => c.method === "DELETE")).toMatchObject({ path: `/api/projects/${pid}/steering/release-plan` }));
  });
});

describe("Project setup", () => {
  it("keeps steering and code apart, and shows where the orchestrator works right now", async () => {
    page(`/p/${pid}/setup`);
    expect(await screen.findByText("Server default folder: /srv/default")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "In Commander" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "On the project's server" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "On GitHub" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Open steering/ }).getAttribute("href")).toBe(`/p/${pid}/steering`);
    expect(await screen.findByRole("link", { name: /1 shared with the agents/ })).toBeTruthy();
  });

  it("points the project at its own server over SSH and tests the connection step by step", async () => {
    page(`/p/${pid}/setup`);
    const form = within(await screen.findByRole("form", { name: "Work location" }));
    // Work mode is switched off on this server: offered, explained, not selectable.
    await userEvent.click(form.getByRole("radio", { name: /The project's server/ }));
    expect((form.getByRole("radio", { name: /Work mode/ }) as HTMLInputElement).disabled).toBe(true);
    expect(form.getByText(/Switched off on this server/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Test connection/ })).toHaveProperty("disabled", true);
    await userEvent.type(form.getByLabelText(/Server \(user@host/), "deploy@app-1");
    await userEvent.type(form.getByLabelText("Folder on the server"), "/srv/app");
    await userEvent.type(form.getByLabelText(/Port/), "2222");
    await userEvent.click(form.getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")).toMatchObject({ path: `/api/projects/${pid}/workspace`, body: { location: { kind: "ssh", destination: "deploy@app-1", path: "/srv/app", port: 2222 }, access: "read", allowedCommands: [] } }));
    expect(await screen.findByText("Folder on deploy@app-1: /srv/app")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: /Test connection/ }));
    const steps = within(await screen.findByRole("list", { name: "Connection test" }));
    expect(steps.getByText(/Connected to deploy@app-1/)).toBeTruthy();
    expect(steps.getByText(/claude was not found on the server/)).toBeTruthy();
  });

  it("offers work mode with an explicit command list when the server allows it, and shows a refused folder plainly", async () => {
    workspace = { ...workspace, writesEnabled: true };
    page(`/p/${pid}/setup`);
    const form = within(await screen.findByRole("form", { name: "Work location" }));
    await userEvent.click(form.getByRole("radio", { name: /Folder on this machine/ }));
    await userEvent.type(form.getByLabelText(/Folder \(absolute path\)/), "/etc");
    await userEvent.click(form.getByRole("button", { name: /Save/ }));
    expect((await form.findByRole("alert")).textContent).toContain("outside the folders this server allows");

    await userEvent.clear(form.getByLabelText(/Folder \(absolute path\)/));
    await userEvent.type(form.getByLabelText(/Folder \(absolute path\)/), "/home/modar/code/app");
    await userEvent.click(form.getByRole("radio", { name: /Work mode/ }));
    await userEvent.type(form.getByLabelText(/Commands it may run/), "npm test{enter}git  status");
    await userEvent.click(form.getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT").at(-1)).toMatchObject({ body: { location: { kind: "local", path: "/home/modar/code/app" }, access: "write", allowedCommands: ["npm test", "git status"] } }));
    expect(await screen.findByText("Work mode", { selector: "span.inline-flex, span.inline-flex *" })).toBeTruthy();
  });

  it("hands Commander an existing Claude Code session by its id, and starts its own when the field is empty", async () => {
    page(`/p/${pid}/setup`);
    const form = within(await screen.findByRole("form", { name: "Work location" }));
    // Nothing to continue without a place to find it in.
    expect(form.queryByLabelText(/Continue an existing Claude Code session/)).toBeNull();
    await userEvent.click(form.getByRole("radio", { name: /Folder on this machine/ }));
    await userEvent.type(form.getByLabelText(/Folder \(absolute path\)/), "/home/modar/code/app");
    expect(form.getByText(/a new one is never started in its place/)).toBeTruthy();
    await userEvent.click(form.getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1));
    expect(calls.find((c) => c.method === "PUT")!.body.existingSession).toBeUndefined();

    await userEvent.type(form.getByLabelText(/Continue an existing Claude Code session/), " 0f3c1a2b-1111-4222-8333-444455556666 ");
    await userEvent.click(form.getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT").at(-1)!.body).toMatchObject({ location: { kind: "local", path: "/home/modar/code/app" }, existingSession: { sessionId: "0f3c1a2b-1111-4222-8333-444455556666" } }));
  });
});

describe("Project servers and containers", () => {
  it("picks a server from the list, browses its folders, and saves the chosen folder", async () => {
    page(`/p/${pid}/setup`);
    const form = within(await screen.findByRole("form", { name: "Work location" }));
    await userEvent.click(form.getByRole("radio", { name: /The project's server/ }));
    await userEvent.selectOptions(await form.findByLabelText("Server"), "prod");
    // A listed server needs no address typed.
    expect(form.queryByLabelText(/Server \(user@host/)).toBeNull();
    await userEvent.click(form.getByRole("button", { name: /Browse/ }));
    const dlg = within(await screen.findByRole("dialog", { name: "Choose a folder" }));
    await userEvent.click(await dlg.findByRole("button", { name: /\/srv/ }));
    await userEvent.click(await dlg.findByRole("button", { name: /shop/ }));
    await userEvent.click(await dlg.findByRole("button", { name: /Use this folder/ }));
    expect((form.getByLabelText("Folder on the server") as HTMLInputElement).value).toBe("/srv/shop");
    await userEvent.click(form.getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT" && c.path.endsWith("/workspace"))?.body.location).toEqual({ kind: "ssh", destination: "deploy@10.0.0.5", port: 2222, path: "/srv/shop" }));
    const browse = calls.filter((c) => c.path === "/api/servers/browse");
    expect(browse.at(-1)?.body).toEqual({ target: { kind: "ssh", destination: "deploy@10.0.0.5", port: 2222 }, path: "/srv/shop" });
  });

  it("clones the repository into an empty folder when asked", async () => {
    page(`/p/${pid}/setup`);
    expect(await screen.findByText("The folder is empty. Clone acme/shop into it.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /Clone acme\/shop/ }));
    await waitFor(() => expect(calls.find((c) => c.method === "POST" && c.path.endsWith("/workspace/code"))?.body).toEqual({ action: "clone", via: "ssh" }));
    expect(await screen.findByText("Cloned acme/shop with ssh.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Pull/ })).toHaveProperty("disabled", false);
  });

  it("shows suggested containers with the reason, hides the rest, and links a whole stack", async () => {
    page(`/p/${pid}/setup`);
    expect(await screen.findByText("shop-web-1")).toBeTruthy();
    expect(screen.getAllByText("suggested")).toHaveLength(2);
    expect(screen.queryByText("blog")).toBeNull();
    expect(screen.getByText(/1 more without a hint/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /Link whole stack/ }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT" && c.path.endsWith("/containers"))?.body).toEqual({ links: [{ source: "ssh:prod", kind: "stack", name: "shop" }] }));
    expect(await screen.findAllByText("linked with its stack")).toHaveLength(2);
    await userEvent.click(screen.getByLabelText(/Show every container/));
    expect(screen.getByText("blog")).toBeTruthy();
  });
});
