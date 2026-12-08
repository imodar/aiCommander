import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import { afterEach, describe, expect, it } from "vitest";
import type { ActivityView } from "../src/direct/service";
import { digest, type Runner, SecretaryService, type SecretaryDeps } from "../src/secretary/service";
import { createProject, login, startServer, type TestServer } from "./helpers";

/*
 * The secretary sorts only requests written in Commander's "Ask Commander" box. A small model decides the
 * route; these tests replace the model with a scripted runner and check what Commander then does.
 */

const until = async (f: () => Promise<boolean> | boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out");
};

const node = (name: string, state: "working" | "idle", title: string) => ({ kind: "session" as const, id: `${name}-id`, name, title, lastPrompt: null, currentStep: null, plan: [], usage: null, lastTool: { name: "Bash", detail: "npm test" }, model: "claude-opus-5-5", idleSeconds: 3, state, children: [] });

async function harness(o: { decide: (prompt: string) => object; maxParallel?: number; tree?: () => ActivityView }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "aic-sec-"));
  const store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" });
  const calls: Array<{ kind: string; detail: unknown }> = [];
  const runs: Array<Parameters<Runner>[0]> = [];
  const runner: Runner = async (r) => {
    runs.push(r);
    if (r.schema) return { ok: true, text: JSON.stringify(o.decide(r.prompt)), costUsd: 0.001 };
    return { ok: true, text: `research answer from ${r.model} in ${r.cwd}` };
  };
  let sessions = 0;
  const started: string[] = [];
  const deps: SecretaryDeps = {
    files: store.files,
    claudePath: async () => "/bin/false",
    accountEnv: async (id) => (id ? { CLAUDE_CONFIG_DIR: `/acc/${id}` } : {}),
    workdir: async () => ({ path: "/repo" }),
    tree: async () =>
      o.tree?.() ?? {
        at: "",
        sources: [
          { id: "auto-lane1", label: "lane1", kind: "docker", sessions: [{ tmuxSession: "orch", running: true, node: node("orch", "working", "Refactor the billing module") }] },
          { id: "commander", label: "Started from Commander", kind: "commander", sessions: started.map((n) => ({ tmuxSession: n, running: true, secretaryRequest: "sr_0000000000000000", node: node(n, "working", "x") })) },
        ],
      },
    agents: async () => [{ name: "orch", state: "working: Refactor the billing module" }],
    send: async (pid, owner, to, text, key) => {
      calls.push({ kind: "send", detail: { pid, owner, to, text, key } });
      return { messageId: "cm_1" };
    },
    messageStatus: (id) => (id === "cm_1" ? { status: "queued", to: "orch" } : null),
    startSession: async (pid, s) => {
      calls.push({ kind: "start", detail: { pid, ...s } });
      const name = `cc-${++sessions}`;
      started.push(name);
      return { id: `ds_${sessions}`, name };
    },
    paused: () => false,
    runner,
  };
  const sec = await SecretaryService.load(deps);
  if (o.maxParallel !== undefined) await sec.setSettings({ accountId: null, model: "haiku", maxParallel: o.maxParallel });
  return { sec, calls, runs, started, store, owner: { id: "owner-1", name: "Modar" } };
}

const decision = (route: string, extra: Record<string, string> = {}) => ({ route, model: "haiku", agent: "", title: "T", answer: "", reason: "because", ...extra });

describe("secretary: routes", () => {
  it("answers a status question at once from the live state, without touching any agent", async () => {
    const h = await harness({ decide: (p) => (p.includes("Refactor the billing module") ? decision("answer", { answer: "orch يعمل على إعادة هيكلة الفوترة" }) : decision("answer", { answer: "no state" })) });
    const { request, duplicate } = await h.sec.submit("p1", h.owner, { text: "شو عم يعمل الأورك؟", key: "key-00001" });
    expect(duplicate).toBe(false);
    expect(request.status).toBe("triaging");
    await until(async () => (await h.sec.list("p1"))[0]!.status === "answered");
    expect((await h.sec.list("p1"))[0]).toMatchObject({ answer: "orch يعمل على إعادة هيكلة الفوترة", decision: { route: "answer" }, costUsd: 0.001 });
    expect(h.calls).toEqual([]);
    // The sorting model ran with no tools, no folder, on the configured small model, and saw the live tree.
    expect(h.runs[0]).toMatchObject({ model: "haiku", tools: "none", cwd: null });
    expect(h.runs[0]!.prompt).toContain("orch: WORKING; task: Refactor the billing module");
    // The same key is the same request, never a second one.
    expect((await h.sec.submit("p1", h.owner, { text: "شو عم يعمل الأورك؟", key: "key-00001" })).duplicate).toBe(true);
  });

  it("starts new work in its own session on the model the secretary picked, instead of queueing behind a busy orch", async () => {
    const h = await harness({ decide: () => decision("new_session", { model: "opus", title: "Rewrite auth", answer: "Started in its own session" }) });
    await h.sec.submit("p1", h.owner, { text: "Rewrite the auth layer", key: "key-00002" });
    await until(async () => (await h.sec.list("p1"))[0]!.status === "started");
    expect(h.calls).toEqual([{ kind: "start", detail: expect.objectContaining({ pid: "p1", model: "opus", title: "Rewrite auth", accountId: null }) }]);
    expect((h.calls[0]!.detail as { prompt: string }).prompt).toContain("Rewrite the auth layer");
    expect((await h.sec.list("p1"))[0]).toMatchObject({ session: { name: "cc-1" } });
  });

  it("runs a code question read-only in the project folder", async () => {
    const h = await harness({ decide: () => decision("research", { model: "sonnet" }) });
    await h.sec.submit("p1", h.owner, { text: "Where is the export button handled?", key: "key-00003" });
    await until(async () => (await h.sec.list("p1"))[0]!.status === "answered");
    expect((await h.sec.list("p1"))[0]!.answer).toBe("research answer from sonnet in /repo");
    expect(h.runs[1]).toMatchObject({ model: "sonnet", tools: "read", cwd: "/repo" });
  });

  it("sends a request meant for a named agent to it, and shows that it waits while the agent is busy", async () => {
    const h = await harness({ decide: () => decision("to_agent", { agent: "orch" }) });
    await h.sec.submit("p1", h.owner, { text: "orch: stop the refactor", key: "key-00004" });
    await until(async () => (await h.sec.list("p1"))[0]!.status === "sent");
    expect(h.calls[0]).toMatchObject({ kind: "send", detail: { to: "orch", text: "orch: stop the refactor", owner: { id: "owner-1" } } });
    expect((await h.sec.list("p1"))[0]).toMatchObject({ messageId: "cm_1", delivery: "queued" });
  });

  it("does not invent agents: an unknown name becomes its own session", async () => {
    const h = await harness({ decide: () => decision("to_agent", { agent: "ghost" }) });
    await h.sec.submit("p1", h.owner, { text: "ghost: do it", key: "key-00005" });
    await until(async () => (await h.sec.list("p1"))[0]!.status === "started");
    expect((await h.sec.list("p1"))[0]!.decision).toMatchObject({ route: "new_session", model: "sonnet" });
  });

  it("honours the owner's own choice of route without asking the model", async () => {
    const h = await harness({ decide: () => decision("answer") });
    await h.sec.submit("p1", h.owner, { text: "fix it", key: "key-00006", route: "new_session", model: "haiku" });
    await until(async () => (await h.sec.list("p1"))[0]!.status === "started");
    expect(h.runs).toHaveLength(0);
    expect((await h.sec.list("p1"))[0]).toMatchObject({ forced: true, decision: { route: "new_session", model: "haiku" } });
  });
});

describe("secretary: parallel cap", () => {
  it("waits visibly for a free slot past the cap, and starts when one frees", async () => {
    let busy = true;
    const h = await harness({
      maxParallel: 1,
      decide: () => decision("new_session", { model: "sonnet" }),
      tree: () => ({ at: "", sources: [{ id: "commander", label: "c", kind: "commander", sessions: [{ tmuxSession: "cc-0", running: true, secretaryRequest: "sr_0000000000000001", node: node("cc-0", busy ? "working" : "idle", "earlier work") }] }] }),
    });
    await h.sec.submit("p1", h.owner, { text: "second job", key: "key-00007" });
    await until(async () => (await h.sec.list("p1"))[0]!.status === "waiting_slot");
    expect(h.calls).toHaveLength(0);
    await h.sec.pump();
    expect((await h.sec.list("p1"))[0]!.status).toBe("waiting_slot");
    busy = false;
    await h.sec.pump();
    expect((await h.sec.list("p1"))[0]!.status).toBe("started");
    expect(h.calls).toHaveLength(1);
  });

  it("two requests sorted at the same moment cannot both take the last slot", async () => {
    const h = await harness({ maxParallel: 1, decide: () => decision("new_session", { model: "sonnet" }) });
    await Promise.all([h.sec.submit("p1", h.owner, { text: "job a", key: "key-00011" }), h.sec.submit("p1", h.owner, { text: "job b", key: "key-00012" })]);
    await until(async () => (await h.sec.list("p1")).every((r) => r.status === "started" || r.status === "waiting_slot"));
    expect((await h.sec.list("p1")).map((r) => r.status).sort()).toEqual(["started", "waiting_slot"]);
    expect(h.calls).toHaveLength(1);
  });

  it("with a cap of 0 nothing runs in parallel: the request waits for the owner's choice", async () => {
    const h = await harness({ maxParallel: 0, decide: () => decision("research", { model: "sonnet" }) });
    await h.sec.submit("p1", h.owner, { text: "explain x", key: "key-00008" });
    await until(async () => (await h.sec.list("p1"))[0]!.status === "waiting_slot");
    const id = (await h.sec.list("p1"))[0]!.id;
    await h.sec.redo("p1", id, h.owner, { route: "to_agent", agent: "orch" });
    await until(async () => (await h.sec.list("p1"))[0]!.status === "sent");
  });
});

describe("secretary: failures and restarts", () => {
  it("reports a model failure and a reply it cannot read, and recovers requests cut off by a restart", async () => {
    const h = await harness({ decide: () => ({ nonsense: true }) });
    await h.sec.submit("p1", h.owner, { text: "hello", key: "key-00009" });
    await until(async () => (await h.sec.list("p1"))[0]!.status === "failed");
    expect((await h.sec.list("p1"))[0]!.error).toMatch(/expected format/);
    // A new process finds a request still being sorted: it is reported, not left hanging.
    const again = await SecretaryService.load({ ...({} as SecretaryDeps), files: h.store.files, paused: () => false, notify: () => {} } as SecretaryDeps);
    await h.sec.submit("p1", h.owner, { text: "hello 2", key: "key-00010", route: "answer" });
    const file = await h.store.files.readJson(["system", "secretary", "p1.json"], (await import("zod")).z.any());
    file.requests[1].status = "triaging";
    await h.store.files.writeJson(["system", "secretary", "p1.json"], (await import("zod")).z.any(), file);
    await again.recover(["p1"]);
    expect((await again.list("p1"))[1]).toMatchObject({ status: "failed", error: expect.stringMatching(/restarted/) });
  });

  it("puts the whole live tree, the agents and the earlier requests in what the secretary reads", () => {
    const t: ActivityView = { at: "", sources: [{ id: "a", label: "lane1", kind: "docker", sessions: [{ tmuxSession: "orch", running: true, node: { ...node("orch", "working", "Billing"), children: [{ ...node("Explore", "working", "Find invoices"), kind: "subagent" }] } }] }, { id: "b", label: "lane2", kind: "docker", error: "helper refused", sessions: [] }] };
    const d = digest(t, [{ name: "orch", state: "working" }], [{ id: "sr_0000000000000002", projectId: "p", key: "k", at: "2026-12-07T10:15:00.000Z", updatedAt: "", text: "earlier", status: "answered", answer: "yes" }]);
    expect(d).toContain("- orch: WORKING; task: Billing; last tool: Bash (npm test)");
    expect(d).toContain("  - subagent Explore: WORKING; task: Find invoices");
    expect(d).toContain("lane2: not readable now");
    expect(d).toContain("AGENTS that can receive a message: orch (working)");
    expect(d).toContain('10:15 "earlier" -> ? answered; answer: yes');
  });
});

// ---- through the server: a real tmux session started for new work, and the tree that shows it ----

const hasTmux = (() => {
  try {
    execFileSync("tmux", ["-V"]);
    return process.platform === "linux";
  } catch {
    return false;
  }
})();
let s: TestServer | null = null;
const sockets: string[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  for (const sock of sockets.splice(0)) {
    try {
      execFileSync("tmux", ["-L", sock, "kill-server"], { stdio: "ignore" });
    } catch {
      /* gone */
    }
  }
});

describe.skipIf(!hasTmux)("secretary through the server", () => {
  it("starts Claude Code with the chosen model and the request as its first prompt; the terminal path is untouched", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "aic-sec-srv-"));
    const repo = path.join(base, "repos", "app");
    await mkdir(repo, { recursive: true });
    const fake = path.join(base, "claude");
    await writeFile(fake, `#!/bin/sh\nprintf 'ARGS['; for a in "$@"; do printf '<%s>' "$a"; done; echo ']'\nsleep 60\n`);
    await chmod(fake, 0o755);
    const own = `aic-sec-${process.pid}`;
    sockets.push(own);
    const runner: Runner = async (r) => ({ ok: true, text: JSON.stringify(r.prompt.includes("Add a CSV export") ? decision("new_session", { model: "sonnet", title: "CSV export" }) : decision("answer", { answer: "nothing runs" })) });
    s = await startServer({ config: { workspaceRoots: [path.join(base, "repos")] }, orchestratorDefaults: { claudePath: fake }, direct: { commanderSocket: own }, secretaryRunner: runner });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    expect((await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/workspace`, headers: b.headers(), payload: { location: { kind: "local", path: repo } } })).statusCode).toBe(200);

    const ask = await s.app.inject({ method: "POST", url: `/api/secretary/projects/${p.id}/requests`, headers: b.headers(), payload: { text: "Add a CSV export", idempotencyKey: "ask-0000001" } });
    expect(ask.statusCode).toBe(202);
    let list: { requests: Array<{ status: string; session?: { name: string } }> } = { requests: [] };
    await until(async () => {
      list = (await s!.app.inject({ method: "GET", url: `/api/secretary/projects/${p.id}/requests`, headers: b.headers() })).json();
      return list.requests[0]?.status === "started";
    });
    const name = list.requests[0]!.session!.name;
    let screen = "";
    await until(() => {
      screen = execFileSync("tmux", ["-L", own, "capture-pane", "-p", "-J", "-t", `=${name}:`]).toString();
      return screen.includes("ARGS[");
    });
    expect(screen).toContain("<--model><sonnet>");
    expect(screen).toMatch(/<--><Add a CSV export/);

    // The live tree shows it (no transcript yet: unknown, never "idle").
    const tree = (await s.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/tree`, headers: b.headers() })).json() as ActivityView;
    const row = tree.sources.find((x) => x.id === "commander")!.sessions.find((x) => x.tmuxSession === name)!;
    expect(row).toMatchObject({ model: "sonnet", running: true, node: { state: "unknown", title: "CSV export" } });

    // A session started by hand from the terminal path gets no model and no prompt.
    const started = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/sessions`, headers: b.headers(), payload: { title: "Main" } });
    const plain = started.json() as { name: string };
    await until(() => execFileSync("tmux", ["-L", own, "capture-pane", "-p", "-J", "-t", `=${plain.name}:`]).toString().includes("ARGS["));
    const plainScreen = execFileSync("tmux", ["-L", own, "capture-pane", "-p", "-J", "-t", `=${plain.name}:`]).toString();
    expect(plainScreen).not.toContain("--model");
    expect(plainScreen).not.toContain("<-->");

    // Settings: owner only, validated.
    expect((await s.app.inject({ method: "PUT", url: "/api/secretary/settings", headers: b.headers(), payload: { accountId: null, model: "sonnet", maxParallel: 3 } })).json()).toMatchObject({ model: "sonnet", maxParallel: 3 });
    expect((await s.app.inject({ method: "PUT", url: "/api/secretary/settings", headers: b.headers(), payload: { accountId: null, model: "opus", maxParallel: 3 } })).statusCode).toBe(400);
    expect((await s.app.inject({ method: "GET", url: `/api/secretary/projects/${p.id}/requests` })).statusCode).toBe(401);
  }, 30_000);
});
