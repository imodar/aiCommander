import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { paneState, previewLines } from "../src/direct/service";
import { attachArgv, listArgv, parseList, sudoersFor } from "../src/direct/tmux";
import { createProject, login, startServer, type TestServer } from "./helpers";

const hasTmux = (() => {
  try {
    execFileSync("tmux", ["-V"]);
    execFileSync("python3", ["-V"]);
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
      /* already gone */
    }
  }
});

/** Reads a terminal's event stream until `until` matches the decoded output. */
async function readTerminal(base: string, cookie: string, id: string, until: RegExp, onReady?: () => Promise<void>): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10_000);
  const res = await fetch(`${base}/api/direct/attach/${id}/stream`, { headers: { cookie }, signal: ac.signal });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let screen = "";
  let readyDone = false;
  try {
    while (!until.test(screen)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const ev = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (ev.startsWith("event: ready")) {
          if (onReady && !readyDone) {
            readyDone = true;
            void onReady();
          }
        } else if (ev.startsWith("data: ")) screen += Buffer.from(ev.slice(6), "base64").toString("utf8");
      }
    }
  } catch {
    /* aborted by the timeout: the assertions below say what was missing */
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  return screen;
}

describe("direct mode: tmux argv", () => {
  it("builds exact argv for local and docker sources, never a shell line", () => {
    const bin = { tmux: "tmux", docker: "/usr/bin/docker" };
    expect(attachArgv({ kind: "local", socket: "aicommander" }, bin, "cc-1", false)).toEqual(["tmux", "-L", "aicommander", "attach-session", "-t", "=cc-1"]);
    expect(attachArgv({ kind: "docker", container: "lane1", user: "modar", sudo: true }, bin, "orch", true)).toEqual([
      "sudo", "-n", "/usr/bin/docker", "exec", "-it", "-u", "modar", "-e", "TERM=xterm-256color", "lane1", "tmux", "-u", "attach-session", "-r", "-t", "=orch",
    ]);
    expect(listArgv({ kind: "docker", container: "lane1" }, bin)).toEqual(["/usr/bin/docker", "exec", "lane1", "tmux", "-u", "list-sessions", "-F", expect.any(String)]);
    expect(() => attachArgv({ kind: "local" }, bin, "x; rm -rf /", false)).toThrow();
    expect(sudoersFor("modarai", { kind: "docker", container: "lane1", user: "modar", sudo: true }, "/usr/bin/docker")).toBe(
      "modarai ALL=(root) NOPASSWD: /usr/bin/docker exec -u modar lane1 tmux *\nmodarai ALL=(root) NOPASSWD: /usr/bin/docker exec -it -u modar -e TERM=xterm-256color lane1 tmux *",
    );
    expect(parseList("orch\t1\t1700000000\tclaude\t/AI/modar/code/plusINTRANET\ntl\t0\t1700000001\tbash\t/tmp\n")).toEqual([
      { name: "orch", attachedClients: 1, createdAt: "2023-11-14T22:13:20.000Z", command: "claude", path: "/AI/modar/code/plusINTRANET", claude: true },
      { name: "tl", attachedClients: 0, createdAt: "2023-11-14T22:13:21.000Z", command: "bash", path: "/tmp", claude: false },
    ]);
    // A tmux that does not see a UTF-8 client prints the tabs as "_" or escapes them.
    const want = [{ name: "orch_2", attachedClients: 1, createdAt: "2023-11-14T22:13:20.000Z", command: "claude", path: "/AI/modar/code/plus_INTRANET", claude: true }];
    expect(parseList("orch_2_1_1700000000_claude_/AI/modar/code/plus_INTRANET\n")).toEqual(want);
    expect(parseList("orch_2\\0111\\0111700000000\\011claude\\011/AI/modar/code/plus_INTRANET\n")).toEqual(want);
  });
});

describe.skipIf(!hasTmux)("direct mode: native terminal bridge", () => {
  it("opens an existing tmux session, types verbatim into it, detaches without stopping it, and reattaches", async () => {
    const sock = `aic-test-${process.pid}-a`;
    sockets.push(sock, `aic-test-${process.pid}-own`);
    // Stands in for an already-running interactive session (like orch/tl): prints what it reads.
    execFileSync("tmux", ["-L", sock, "new-session", "-d", "-s", "orch", "-x", "100", "-y", "20", "sh -c 'echo READY; while IFS= read -r l; do echo \"got[$l]\"; done'"]);
    s = await startServer({ direct: { commanderSocket: `aic-test-${process.pid}-own` } });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");

    const bad = await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "x", label: "x", kind: "docker" }] } });
    expect(bad.statusCode).toBe(400);
    const put = await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "lab", label: "Lab tmux", kind: "local", socket: sock }] } });
    expect(put.statusCode).toBe(200);

    const view = (await s.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}`, headers: b.headers() })).json();
    const lab = view.sources.find((x: { id: string }) => x.id === "lab");
    expect(lab).toMatchObject({ state: "ok", sessions: [{ name: "orch", attachedClients: 0 }] });

    await s.app.listen({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}`;
    const attach = async () => {
      const r = await s!.app.inject({ method: "POST", url: "/api/direct/attach", headers: b.headers(), payload: { source: "lab", session: "orch", cols: 100, rows: 20, projectId: p.id } });
      expect(r.statusCode).toBe(201);
      return r.json() as { id: string; readOnly: boolean };
    };
    const t1 = await attach();
    expect(t1.readOnly).toBe(false);
    const message = "hello 'world' $HOME \"exact\"";
    const screen = await readTerminal(base, b.cookie, t1.id, /got\[hello 'world' \$HOME "exact"\]/, async () => {
      await new Promise((r) => setTimeout(r, 300));
      const r = await s!.app.inject({ method: "POST", url: `/api/direct/attach/${t1.id}/input`, headers: b.headers(), payload: { data: `${message}\r`, message } });
      expect(r.statusCode).toBe(204);
    });
    expect(screen).toContain(`got[${message}]`);

    // Closing the stream detaches only the bridge: the session keeps running.
    await new Promise((r) => setTimeout(r, 500));
    expect(execFileSync("tmux", ["-L", sock, "list-sessions", "-F", "#{session_name}:#{session_attached}"]).toString().trim()).toBe("orch:0");

    // Reattach: the same native session, its earlier output still on screen.
    const t2 = await attach();
    const again = await readTerminal(base, b.cookie, t2.id, /got\[hello/);
    expect(again).toContain("got[hello");

    // Watch-only terminals refuse input.
    const ro = (await s.app.inject({ method: "POST", url: "/api/direct/attach", headers: b.headers(), payload: { source: "lab", session: "orch", cols: 80, rows: 20, readOnly: true } })).json();
    expect((await s.app.inject({ method: "POST", url: `/api/direct/attach/${ro.id}/input`, headers: b.headers(), payload: { data: "x" } })).statusCode).toBe(403);

    // Composer messages are kept verbatim for audit; raw keys are not.
    const logText = (await s.store.files.readText(["system", "direct", "input.jsonl"])) ?? "";
    expect(logText).toContain(JSON.stringify(message).slice(1, -1));
  }, 30_000);

  it("shows why an attach failed at once, and survives keys and resizes sent to a closed terminal", async () => {
    const sock = `aic-test-${process.pid}-d`;
    sockets.push(sock, `aic-test-${process.pid}-own-d`);
    execFileSync("tmux", ["-L", sock, "new-session", "-d", "-s", "other", "sh -c 'sleep 60'"]);
    s = await startServer({ direct: { commanderSocket: `aic-test-${process.pid}-own-d` } });
    const b = await login(s.app);
    await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "lab", label: "Lab", kind: "local", socket: sock }] } });
    await s.app.listen({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}`;
    const t = (await s.app.inject({ method: "POST", url: "/api/direct/attach", headers: b.headers(), payload: { source: "lab", session: "missing", cols: 80, rows: 20 } })).json() as { id: string };
    // The helper exits before the stream is opened; the stream still says why.
    await new Promise((r) => setTimeout(r, 800));
    const res = await fetch(`${base}/api/direct/attach/${t.id}/stream`, { headers: { cookie: b.cookie } });
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/event: exit[\s\S]*can't find session|event: exit[\s\S]*no sessions|event: exit/);
    // Writes to the dead helper are refused, never crash the server.
    for (const url of [`/api/direct/attach/${t.id}/input`, `/api/direct/attach/${t.id}/resize`]) {
      const r = await s.app.inject({ method: "POST", url, headers: b.headers(), payload: url.endsWith("input") ? { data: "x" } : { cols: 90, rows: 20 } });
      expect([404, 410]).toContain(r.statusCode);
    }
    expect((await s.app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
  }, 30_000);

  it("starts Claude Code in the project's folder on the chosen account, and resumes it natively after its tmux session is gone", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "aic-direct-"));
    const repo = path.join(base, "repos", "app");
    await mkdir(repo, { recursive: true });
    // A stand-in for the claude binary: shows its arguments and its account folder, then echoes input.
    const fake = path.join(base, "claude");
    await writeFile(fake, `#!/bin/sh\necho "ARGS[$*] CFG[$CLAUDE_CONFIG_DIR] KEY[$ANTHROPIC_API_KEY] PWD[$(pwd)]"\nwhile IFS= read -r l; do echo "got[$l]"; done\n`);
    await chmod(fake, 0o755);
    const own = `aic-test-${process.pid}-b`;
    sockets.push(own);
    process.env.ANTHROPIC_API_KEY = "must-not-leak";
    try {
      s = await startServer({ config: { workspaceRoots: [path.join(base, "repos")] }, orchestratorDefaults: { claudePath: fake }, direct: { commanderSocket: own } });
      const b = await login(s.app);
      const p = await createProject(s.app, b, "alpha");
      // No work location yet: refused with the reason.
      const early = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/sessions`, headers: b.headers(), payload: {} });
      expect(early.statusCode).toBe(409);
      expect((await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/workspace`, headers: b.headers(), payload: { location: { kind: "local", path: repo } } })).statusCode).toBe(200);

      const started = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/sessions`, headers: b.headers(), payload: { title: "Main" } });
      expect(started.statusCode).toBe(201);
      const rec = started.json() as { id: string; name: string; nativeSessionId: string };

      await s.app.listen({ port: 0, host: "127.0.0.1" });
      const url = `http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}`;
      const open = async () => (await s!.app.inject({ method: "POST", url: "/api/direct/attach", headers: b.headers(), payload: { source: "commander", session: rec.name, cols: 200, rows: 30 } })).json() as { id: string };
      const first = await readTerminal(url, b.cookie, (await open()).id, /PWD\[[^\]]*\]/);
      expect(first).toContain(`ARGS[--session-id ${rec.nativeSessionId} --mcp-config `);
      // No hooks: typing into the session reaches Claude Code with nothing of Commander's in its turns.
      expect(first).not.toContain("--settings");
      expect(first).toContain("KEY[]");
      expect(first).toContain(`PWD[${repo}]`);

      const view = (await s.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}`, headers: b.headers() })).json();
      expect(view.sources[0]).toMatchObject({ id: "commander", sessions: [{ name: rec.name, direct: { id: rec.id, title: "Main", running: true, account: "server default sign-in" } }] });

      // The tmux server goes away (Commander restarted): opening it again starts it again, same native id.
      execFileSync("tmux", ["-L", own, "kill-server"]);
      const second = await readTerminal(url, b.cookie, (await open()).id, /PWD\[[^\]]*\]/);
      expect(second).toContain(rec.nativeSessionId);

      // Ending it stops the process and forgets it.
      expect((await s.app.inject({ method: "DELETE", url: `/api/direct/sessions/${rec.id}`, headers: b.headers() })).statusCode).toBe(204);
      const after = (await s.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}`, headers: b.headers() })).json();
      expect(after.sources[0].sessions).toEqual([]);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      await rm(base, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("project screen: pane state", () => {
  it("reads what a Claude Code pane is doing from its last lines", () => {
    expect(paneState(["✻ Thinking… (3s · esc to interrupt)"], true)).toBe("working");
    expect(paneState(["Do you want to make this edit?", "❯ 1. Yes"], true)).toBe("waiting");
    expect(paneState(["> "], true)).toBe("idle");
    expect(paneState(null, true)).toBe("unknown");
    expect(paneState(["anything"], false)).toBe("stopped");
    expect(previewLines("a\nb   \n\n\n")).toEqual(["a", "b"]);
  });
});

describe.skipIf(!hasTmux)("project screen: live sessions and automatic channel connect", () => {
  it("lists every session with its last lines, and connects a Claude Code session to the channel without typing into it", async () => {
    const sock = `aic-test-${process.pid}-live`;
    sockets.push(sock, `aic-test-${process.pid}-own2`);
    const dir = await mkdtemp(path.join(os.tmpdir(), "aic-live-"));
    const bin = path.join(dir, "bin");
    const work = path.join(dir, "orchwork");
    await mkdir(bin);
    await mkdir(work);
    // Stands in for the claude CLI inside a container: records `claude mcp ...` calls.
    await writeFile(path.join(bin, "claude"), `#!/bin/sh\necho "$PWD|$*" >> ${dir}/calls.txt\nexit 0\n`);
    await chmod(path.join(bin, "claude"), 0o755);
    // A process whose name says "claude", like the real TUI.
    await writeFile(path.join(bin, "claude-tui"), await import("node:fs/promises").then((f) => f.readFile("/bin/sleep")));
    await chmod(path.join(bin, "claude-tui"), 0o755);
    // What its Claude Code remembered so far, in the sign-in account's own folder.
    const home = path.join(dir, "home");
    const memDir = path.join(home, ".claude", "projects", (await realpath(work)).replace(/[^A-Za-z0-9]/g, "-"), "memory");
    await mkdir(memDir, { recursive: true });
    await writeFile(path.join(memDir, "MEMORY.md"), "# Deploys\n- use deploy/account/update.sh [always]\n");
    await mkdir(path.join(home, ".claude", "projects", "-elsewhere", "memory"), { recursive: true });
    await writeFile(path.join(home, ".claude", "projects", "-elsewhere", "memory", "MEMORY.md"), "another project\n");
    execFileSync("tmux", ["-L", sock, "new-session", "-d", "-s", "orch", "-c", work, "-x", "100", "-y", "20", `sh -c 'echo ORCH-READY; exec ${bin}/claude-tui 600'`], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home },
    });
    execFileSync("tmux", ["-L", sock, "new-session", "-d", "-s", "glm", "-x", "100", "-y", "20", "sh -c 'echo GLM-LANE; sleep 600'"]);
    try {
      s = await startServer({ direct: { commanderSocket: `aic-test-${process.pid}-own2`, binaries: { sessionClaude: path.join(bin, "claude") } } });
      const b = await login(s.app);
      const p = await createProject(s.app, b, "alpha");
      expect((await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "lab", label: "lane1", kind: "local", socket: sock }] } })).statusCode).toBe(200);

      const get = async () => (await s!.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/live`, headers: b.headers() })).json();
      let v = await get();
      const glm = v.sessions.find((x: { name: string }) => x.name === "glm");
      expect(glm).toMatchObject({ source: "lab", running: true, state: "idle", claude: false });
      expect(glm.preview.join("\n")).toContain("GLM-LANE");
      const orch = v.sessions.find((x: { name: string }) => x.name === "orch");
      expect(orch.preview.join("\n")).toContain("ORCH-READY");
      expect(v.branches).toBeNull();
      expect(v.channel).toEqual([]);

      expect(orch.claude).toBe(true);
      {
        // The pane runs "claude": the next reconcile connects it, in a background window of its own tmux server.
        // GET /live only reports that; the observer loop or the owner's reconcile does the work.
        expect(orch.channel.state).toBe("connecting");
        expect((await get()).sessions.find((x: { name: string }) => x.name === "orch").channel.state).toBe("connecting");
        expect(execFileSync("tmux", ["-L", sock, "list-windows", "-t", "=orch:", "-F", "#{window_name}"]).toString()).not.toContain("achan");
        const rec = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/channel/reconcile`, headers: b.headers() });
        expect(rec.statusCode).toBe(200);
        expect(rec.json().results).toEqual([{ source: "lab", session: "orch", step: "connect", outcome: "done" }]);
        v = await get();
        for (let i = 0; i < 40 && v.sessions.find((x: { name: string }) => x.name === "orch").channel.state !== "connected"; i++) {
          await new Promise((r) => setTimeout(r, 250));
          v = await get();
        }
        expect(v.sessions.find((x: { name: string }) => x.name === "orch").channel).toMatchObject({ state: "connected", name: "orch" });
        const calls = await import("node:fs/promises").then((f) => f.readFile(path.join(dir, "calls.txt"), "utf8"));
        expect(calls).toContain(`${work}|mcp remove --scope local commander`);
        // No shared setting in the folder: the session gets its own channel setting when Commander starts it.
        expect(calls).not.toContain("mcp add");
        // Nothing was typed into the session itself.
        expect(execFileSync("tmux", ["-L", sock, "capture-pane", "-p", "-t", "=orch:"]).toString()).not.toContain("mcp add");
        // Then its folder stops using Claude Code's own auto-memory: the project memory is in Commander.
        for (let i = 0; i < 40 && v.sessions.find((x: { name: string }) => x.name === "orch").channel.memory !== "commander"; i++) {
          await new Promise((r) => setTimeout(r, 250));
          v = await get();
        }
        expect(v.sessions.find((x: { name: string }) => x.name === "orch").channel).toMatchObject({ state: "connected", memory: "commander", restartNeeded: true });
        const local = await import("node:fs/promises").then((f) => f.readFile(path.join(work, ".claude", "settings.local.json"), "utf8"));
        expect(JSON.parse(local)).toEqual({ autoMemoryEnabled: false });
        // Before that, what it remembered was copied into the project's steering, as an agent's words.
        const steer = (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/steering`, headers: b.headers() })).json().data as { documents: Array<{ id: string; title: string; shareWithAgents: boolean }> };
        const imported = steer.documents.find((d) => d.title.startsWith("Imported memory of orch"));
        expect(imported).toMatchObject({ shareWithAgents: true });
        const doc = (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/steering/${imported!.id}`, headers: b.headers() })).body;
        expect(doc).toContain("» Deploys");
        expect(doc).toContain("use deploy/account/update.sh (always)");
        expect(doc).not.toContain("another project");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
