import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentNode } from "../src/direct/activity";
import { buildBoard, parseWorktrees } from "../src/direct/board";
import { askOf } from "../src/direct/chat";
import { createProject, login, startServer, type TestServer } from "./helpers";

/*
 * The "needs you" window (sessions waiting on the owner, answered from Commander) and the read-only
 * project board built from Claude Code's plan, git and GitHub.
 */

const node = (over: Partial<AgentNode> = {}): AgentNode => ({
  kind: "session",
  id: "sid",
  name: "orch",
  title: "Export fix",
  lastPrompt: null,
  currentStep: null,
  lastTool: { name: "Bash", detail: "npm test" },
  model: "claude-opus-5-5",
  plan: [],
  usage: null,
  idleSeconds: 3,
  state: "working",
  children: [],
  ...over,
});

const QUESTION = [
  "● Bash(rm -rf build)",
  "",
  "────────────────────────────────────────",
  " Bash command",
  "   rm -rf build",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and don't ask again for rm commands",
  "   3. No, and tell Claude what to do differently (esc)",
];

describe("the question on a Claude Code screen", () => {
  it("reads the question and its numbered options", () => {
    const a = askOf(QUESTION);
    expect(a?.options.map((o) => o.key)).toEqual(["1", "2", "3"]);
    expect(a?.options[0]?.label).toBe("Yes");
    expect(a?.question).toContain("Do you want to proceed?");
  });
  it("is null when no question shows", () => {
    expect(askOf(["● Done.", "", "────", "❯ ", "────"])).toBeNull();
    expect(askOf(null)).toBeNull();
  });
});

describe("the project board", () => {
  const now = Date.parse("2026-12-08T12:00:00Z");
  it("puts plan steps, worktrees, branches, PRs, issues, problems and waits in their columns", () => {
    const cards = buildBoard({
      now,
      base: "main",
      sessions: [
        {
          name: "orch",
          node: node({
            plan: [
              { id: "1", text: "Read code", active: "Reading code", status: "completed" },
              { id: "2", text: "Fix bug", active: "Fixing the bug", status: "in_progress" },
              { id: "3", text: "Write tests", active: null, status: "pending" },
            ],
            children: [node({ kind: "subagent", id: "a1", name: "Explore", plan: [{ id: "1", text: "Scan", active: null, status: "pending" }] })],
          }),
        },
      ],
      worktrees: [
        { path: "/w/app", branch: "main", head: "a".repeat(40), ahead: 0, behind: 0, dirty: 0, subject: null, at: null },
        { path: "/w/app/.wt/t1", branch: "task/t1", head: "b".repeat(40), ahead: 3, behind: 1, dirty: 2, subject: "wip", at: "2026-12-08T11:00:00Z" },
        { path: "/w/app/.wt/t2", branch: "task/t2", head: "c".repeat(40), ahead: 1, behind: 0, dirty: 0, subject: "x", at: null },
      ],
      branches: [
        { name: "main", at: null, subject: "", ahead: null },
        { name: "old-idea", at: "2026-11-01T00:00:00Z", subject: "try", ahead: 2 },
        { name: "merged-away", at: "2026-11-01T00:00:00Z", subject: "", ahead: 0 },
        { name: "task/t1", at: null, subject: "", ahead: 3 },
      ],
      pulls: [
        { number: 7, title: "Task two", branch: "task/t2", state: "open", draft: false, url: "https://github.com/o/r/pull/7", author: "orch", at: null },
        { number: 5, title: "Old merged", branch: "x", state: "merged", draft: false, url: "https://github.com/o/r/pull/5", author: null, at: "2026-11-01T00:00:00Z" },
        { number: 6, title: "Fresh merged", branch: "y", state: "merged", draft: false, url: "https://github.com/o/r/pull/6", author: null, at: "2026-12-07T00:00:00Z" },
      ],
      issues: [{ number: 9, title: "Login broken", url: "https://github.com/o/r/issues/9", labels: ["bug"], at: null }],
      problems: [{ id: "inc_1", title: "tl is not running", impact: "x", responsible: "owner", at: null }],
      waiting: [{ projectId: "p", source: "lab", sourceLabel: "Lab", session: "tl", title: "tl", since: "2026-12-08T11:59:00Z", seenAt: "2026-12-08T12:00:00Z", question: "Do you want to proceed?", options: [{ key: "1", label: "Yes" }], lines: [] }],
    });
    const col = (c: string) => cards.filter((x) => x.column === c).map((x) => x.title);
    expect(col("todo")).toEqual(["Write tests", "Scan", "Login broken"]);
    expect(col("doing")).toEqual(["Fixing the bug", "task/t1"]);
    expect(col("needs")).toEqual(["Do you want to proceed?", "tl is not running"]);
    expect(col("review")).toEqual(["task/t2", "old-idea", "Task two"]);
    expect(col("done")).toEqual(["Read code", "Fresh merged"]);
    expect(cards.find((c) => c.title === "task/t1")?.meta).toEqual(["3 ahead of main", "1 behind", "2 uncommitted"]);
    expect(cards.find((c) => c.title === "Scan")?.who).toBe("orch › Explore");
  });

  it("parses git worktree list --porcelain", () => {
    const text = `worktree /w/app\nHEAD ${"a".repeat(40)}\nbranch refs/heads/main\n\nworktree /w/app/.wt/t1\nHEAD ${"b".repeat(40)}\ndetached\n`;
    expect(parseWorktrees(text)).toEqual([
      { path: "/w/app", head: "a".repeat(40), branch: "main" },
      { path: "/w/app/.wt/t1", head: "b".repeat(40), branch: null },
    ]);
  });
});

const hasTmux = (() => {
  try {
    execFileSync("tmux", ["-V"]);
    return true;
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

describe.skipIf(!hasTmux)("needs you: waiting sessions answered from Commander", () => {
  it("lists a session that shows a question, sends the owner's key, refuses once it moved on", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "aic-wait-"));
    const script = path.join(dir, "ask.sh");
    // Stand-in for Claude Code's permission prompt: prints the question, then shows the key it got.
    await writeFile(script, `printf '%s\\n' ${QUESTION.map((l) => `'${l.replace(/'/g, "'\\''")}'`).join(" ")}\nstty -icanon -echo; k=$(dd bs=1 count=1 2>/dev/null); clear; echo "answered[$k]"; sleep 60\n`);
    const lab = `aic-wait-${process.pid}`;
    sockets.push(lab, `aic-wait-own-${process.pid}`);
    execFileSync("tmux", ["-L", lab, "new-session", "-d", "-s", "tl", "-x", "120", "-y", "30", "sh", script]);
    s = await startServer({ direct: { commanderSocket: `aic-wait-own-${process.pid}` } });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    expect((await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "lab", label: "Lab", kind: "local", socket: lab, projectId: p.id }] } })).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 400));
    const live = await s.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/live`, headers: b.headers() });
    expect((live.json() as { sessions: Array<{ name: string; state: string }> }).sessions.find((x) => x.name === "tl")?.state).toBe("waiting");

    const w = (await s.app.inject({ method: "GET", url: "/api/direct/waiting", headers: b.headers() })).json() as { items: Array<{ session: string; projectName: string; options: Array<{ key: string }>; question: string }> };
    expect(w.items).toHaveLength(1);
    expect(w.items[0]).toMatchObject({ session: "tl", projectName: "alpha" });
    expect(w.items[0]!.options.map((o) => o.key)).toEqual(["1", "2", "3"]);

    const bad = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/answer`, headers: b.headers(), payload: { source: "lab", session: "tl", key: "rm -rf" } });
    expect(bad.statusCode).toBe(400);
    const ok = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/answer`, headers: b.headers(), payload: { source: "lab", session: "tl", key: "2" } });
    expect(ok.statusCode).toBe(204);
    const t0 = Date.now();
    let screen = "";
    while (Date.now() - t0 < 5000 && !screen.includes("answered[")) {
      await new Promise((r) => setTimeout(r, 100));
      screen = execFileSync("tmux", ["-L", lab, "capture-pane", "-p", "-t", "=tl:"]).toString();
    }
    expect(screen).toContain("answered[2]");
    expect(((await s.app.inject({ method: "GET", url: "/api/direct/waiting", headers: b.headers() })).json() as { items: unknown[] }).items).toEqual([]);
    // The question is gone: a late tap is refused, nothing is typed.
    const late = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/answer`, headers: b.headers(), payload: { source: "lab", session: "tl", key: "1" } });
    expect(late.statusCode).toBe(409);
    // Another project's session cannot be answered through this project.
    const q = await createProject(s.app, b, "beta");
    expect((await s.app.inject({ method: "POST", url: `/api/direct/projects/${q.id}/answer`, headers: b.headers(), payload: { source: "lab", session: "tl", key: "1" } })).statusCode).toBe(404);
  }, 30_000);
});
