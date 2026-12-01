import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProject, login, startServer, type TestServer } from "./helpers";

/*
 * Start and Restart for a Claude Code session Commander did not start (orch in a container, here a
 * local tmux server): Commander remembers it, finds its conversation id in Claude Code's own
 * ~/.claude/sessions/<pid>.json, and starts it again in its folder with --resume <that id>.
 */
const hasTmux = (() => {
  try {
    execFileSync("tmux", ["-V"]);
    return true;
  } catch {
    return false;
  }
})();

const ID = "0f0f0f0f-1111-2222-3333-444444444444";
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

const pane = (sock: string, name: string) => execFileSync("tmux", ["-L", sock, "capture-pane", "-p", "-t", `=${name}:`]).toString();
async function waitFor<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const t0 = Date.now();
  let v = await fn();
  while (!ok(v) && Date.now() - t0 < ms) {
    await new Promise((r) => setTimeout(r, 150));
    v = await fn();
  }
  return v;
}

describe.skipIf(!hasTmux)("native sessions: start and restart from the project screen", () => {
  it("remembers orch, restarts it with its own conversation, lists it when stopped and starts it again", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "aic-native-"));
    const work = path.join(home, "code", "app");
    await mkdir(path.join(home, ".local", "bin"), { recursive: true });
    await mkdir(work, { recursive: true });
    // Stand-in for Claude Code: registers itself the way Claude Code does, prints its arguments, echoes lines.
    await writeFile(
      path.join(home, ".local", "bin", "claude"),
      `#!/bin/sh\n[ "$1" = mcp ] && exit 0\nmkdir -p "$HOME/.claude/sessions"\nprintf '{"pid":%s,"sessionId":"${ID}","cwd":"%s"}' $$ "$PWD" > "$HOME/.claude/sessions/$$.json"\necho "Claude Code ARGS[$*]"\nwhile IFS= read -r l; do echo "got[$l]"; done\n`,
    );
    await chmod(path.join(home, ".local", "bin", "claude"), 0o755);
    const lab = `aic-native-${process.pid}`;
    const own = `aic-native-own-${process.pid}`;
    sockets.push(lab, own);
    const env = { ...process.env, HOME: home };
    execFileSync("tmux", ["-L", lab, "new-session", "-d", "-s", "orch", "-x", "120", "-y", "30", "-c", work, "sh", "-c", `"$HOME/.local/bin/claude"; sh`], { env });
    execFileSync("tmux", ["-L", lab, "new-session", "-d", "-s", "shell", "-c", work, "sh"], { env });
    try {
      s = await startServer({ direct: { commanderSocket: own } });
      const b = await login(s.app);
      const p = await createProject(s.app, b, "alpha");
      expect((await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "lab", label: "Lab", kind: "local", socket: lab, projectId: p.id }] } })).statusCode).toBe(200);
      type Row = { name: string; running: boolean; state: string; native?: { resumes: string } };
      const live = async () => ((await s!.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/live`, headers: b.headers() })).json() as { sessions: Row[] }).sessions;

      // Seen once, then its own conversation id is found (in the background).
      await waitFor(() => pane(lab, "orch"), (x) => /ARGS\[\]/.test(x));
      const rows = await waitFor(live, (r) => r.find((x) => x.name === "orch")?.native?.resumes === "own");
      expect(rows.find((x) => x.name === "orch")?.native).toEqual({ resumes: "own" });
      expect(rows.find((x) => x.name === "shell")?.native).toBeUndefined(); // not Claude Code

      // Restart: same tmux session, Claude Code again with --resume <its id>.
      const re = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/start`, headers: b.headers(), payload: { source: "lab", session: "orch" } });
      expect(re.statusCode).toBe(200);
      expect(re.json()).toEqual({ restarted: true, resumes: "own" });
      expect(await waitFor(() => pane(lab, "orch"), (x) => x.includes(`ARGS[--resume ${ID}]`))).toContain(`ARGS[--resume ${ID}]`);

      // Stopped: still listed, and Start brings it back under its name, in its folder.
      execFileSync("tmux", ["-L", lab, "kill-session", "-t", "=orch"]);
      const stopped = (await live()).find((x) => x.name === "orch");
      expect(stopped).toMatchObject({ running: false, state: "stopped", native: { resumes: "own" } });
      const st = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/start`, headers: b.headers(), payload: { source: "lab", session: "orch" } });
      expect(st.json()).toEqual({ restarted: false, resumes: "own" });
      expect(await waitFor(() => pane(lab, "orch"), (x) => x.includes(`ARGS[--resume ${ID}]`))).toContain(`ARGS[--resume ${ID}]`);
      expect(execFileSync("tmux", ["-L", lab, "display-message", "-p", "-t", "=orch:", "#{pane_current_path}"]).toString().trim()).toBe(work);

      // Unknown sessions are refused; a stopped one can be forgotten.
      expect((await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/start`, headers: b.headers(), payload: { source: "lab", session: "shell" } })).statusCode).toBe(404);
      execFileSync("tmux", ["-L", lab, "kill-session", "-t", "=orch"]);
      expect((await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/forget`, headers: b.headers(), payload: { source: "lab", session: "orch" } })).statusCode).toBe(204);
      expect((await live()).find((x) => x.name === "orch")).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 40_000);
});
