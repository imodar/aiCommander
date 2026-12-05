import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

const pane = (sock: string, name: string) => execFileSync("tmux", ["-L", sock, "capture-pane", "-p", "-J", "-t", `=${name}:`]).toString();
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
    // Started the way the project starts it: as an agent, with its model.
    execFileSync("tmux", ["-L", lab, "new-session", "-d", "-s", "orch", "-x", "160", "-y", "30", "-c", work, "sh", "-c", `"$HOME/.local/bin/claude" --agent orchestrator --model opus; sh`], { env });
    execFileSync("tmux", ["-L", lab, "new-session", "-d", "-s", "shell", "-c", work, "sh"], { env });
    try {
      s = await startServer({ direct: { commanderSocket: own } });
      const b = await login(s.app);
      const p = await createProject(s.app, b, "alpha");
      expect((await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "lab", label: "Lab", kind: "local", socket: lab, projectId: p.id }] } })).statusCode).toBe(200);
      type Row = { name: string; running: boolean; state: string; native?: { resumes: string } };
      const live = async () => ((await s!.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/live`, headers: b.headers() })).json() as { sessions: Row[] }).sessions;

      // Seen once, then its own conversation id is found (in the background).
      await waitFor(() => pane(lab, "orch"), (x) => x.includes("ARGS[--agent orchestrator --model opus]"));
      const rows = await waitFor(live, (r) => r.find((x) => x.name === "orch")?.native?.resumes === "own");
      expect(rows.find((x) => x.name === "orch")?.native).toEqual({ resumes: "own", account: ".claude" });
      expect(rows.find((x) => x.name === "shell")?.native).toBeUndefined(); // not Claude Code

      // Restart: same tmux session, Claude Code again with --resume <its id> and its own launch flags
      // (without --agent it would run as another agent, outside its definition's limits).
      const re = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/start`, headers: b.headers(), payload: { source: "lab", session: "orch" } });
      expect(re.statusCode).toBe(200);
      expect(re.json()).toEqual({ restarted: true, resumes: "own", launch: ["--agent orchestrator", "--model opus"], launchKnown: true, hooks: false });
      const withFlags = `ARGS[--resume ${ID} --agent orchestrator --model opus]`;
      expect(await waitFor(() => pane(lab, "orch"), (x) => x.includes(withFlags))).toContain(withFlags);

      // Stopped: still listed, and Start brings it back under its name, in its folder.
      execFileSync("tmux", ["-L", lab, "kill-session", "-t", "=orch"]);
      const stopped = (await live()).find((x) => x.name === "orch");
      expect(stopped).toMatchObject({ running: false, state: "stopped", native: { resumes: "own", account: ".claude" } });
      const st = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/start`, headers: b.headers(), payload: { source: "lab", session: "orch" } });
      // A stopped session starts with the flags last read from its process.
      expect(st.json()).toEqual({ restarted: false, resumes: "own", launch: ["--agent orchestrator", "--model opus"], launchKnown: true, hooks: false });
      expect(await waitFor(() => pane(lab, "orch"), (x) => x.includes(withFlags))).toContain(withFlags);
      expect(execFileSync("tmux", ["-L", lab, "display-message", "-p", "-t", "=orch:", "#{pane_current_path}"]).toString().trim()).toBe(work);

      // Commander's hooks: turned on by the owner, they apply at the next start; a session that is not connected
      // to the Agent Channel cannot get them, so it is not restarted at all (never silently without them).
      const on = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/hooks`, headers: b.headers(), payload: { source: "lab", session: "orch", on: true } });
      expect(on.json()).toEqual({ hooks: true, appliesAt: "next start" });
      expect((await live()).find((x) => x.name === "orch")?.native).toMatchObject({ hooks: true });
      const before = pane(lab, "orch");
      const refused = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/start`, headers: b.headers(), payload: { source: "lab", session: "orch" } });
      expect(refused.statusCode).toBe(409);
      expect(refused.body).toMatch(/its channel connection could not be prepared \(it is not connected to the Agent Channel yet\)/);
      expect(pane(lab, "orch")).toBe(before);
      await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/hooks`, headers: b.headers(), payload: { source: "lab", session: "orch", on: false } });

      // Launch settings that cannot be carried exactly: nothing is restarted, and the reason names the flag only.
      execFileSync("tmux", ["-L", lab, "kill-session", "-t", "=orch"]);
      execFileSync("tmux", ["-L", lab, "new-session", "-d", "-s", "orch", "-x", "160", "-y", "30", "-c", work, "sh", "-c", `"$HOME/.local/bin/claude" --agent orchestrator --append-system-prompt secret-text; sh`], { env });
      await waitFor(() => pane(lab, "orch"), (x) => x.includes("--append-system-prompt"));
      const odd = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/start`, headers: b.headers(), payload: { source: "lab", session: "orch" } });
      expect(odd.statusCode).toBe(409);
      expect(odd.body).toMatch(/not restarted: its launch settings cannot be carried over exactly \(--append-system-prompt\)/);
      expect(odd.body).not.toContain("secret-text");
      expect(pane(lab, "orch")).not.toContain("--resume");

      // Unknown sessions are refused; a stopped one can be forgotten.
      expect((await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/start`, headers: b.headers(), payload: { source: "lab", session: "shell" } })).statusCode).toBe(404);
      execFileSync("tmux", ["-L", lab, "kill-session", "-t", "=orch"]);
      expect((await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/forget`, headers: b.headers(), payload: { source: "lab", session: "orch" } })).statusCode).toBe(204);
      expect((await live()).find((x) => x.name === "orch")).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 40_000);

  it("an agent whose Claude Code was closed by hand (its tmux session left at a shell) shows as stopped and starts again with its flags", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "aic-native-"));
    const work = path.join(home, "code", "app");
    await mkdir(path.join(home, ".local", "bin"), { recursive: true });
    await mkdir(work, { recursive: true });
    await writeFile(
      path.join(home, ".local", "bin", "claude"),
      `#!/bin/sh\n[ "$1" = mcp ] && exit 0\nmkdir -p "$HOME/.claude/sessions"\nprintf '{"pid":%s,"sessionId":"${ID}","cwd":"%s"}' $$ "$PWD" > "$HOME/.claude/sessions/$$.json"\necho "Claude Code ARGS[$*]"\nwhile IFS= read -r l; do [ "$l" = quit ] && exit 0; echo "got[$l]"; done\n`,
    );
    await chmod(path.join(home, ".local", "bin", "claude"), 0o755);
    const lab = `aic-native-pm-${process.pid}`;
    const own = `aic-native-pm-own-${process.pid}`;
    sockets.push(lab, own);
    const env = { ...process.env, HOME: home };
    execFileSync("tmux", ["-L", lab, "new-session", "-d", "-s", "pm", "-x", "160", "-y", "30", "-c", work, "sh", "-c", `"$HOME/.local/bin/claude" --agent pm; exec sh`], { env });
    try {
      s = await startServer({ direct: { commanderSocket: own } });
      const b = await login(s.app);
      const p = await createProject(s.app, b, "alpha");
      expect((await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "lab", label: "Lab", kind: "local", socket: lab, projectId: p.id }] } })).statusCode).toBe(200);
      type Row = { name: string; running: boolean; claude: boolean; state: string; native?: { resumes: string } };
      const live = async () => ((await s!.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/live`, headers: b.headers() })).json() as { sessions: Row[] }).sessions;
      await waitFor(() => pane(lab, "pm"), (x) => x.includes("ARGS[--agent pm]"));
      await waitFor(live, (r) => r.find((x) => x.name === "pm")?.native?.resumes === "own");
      // Its launch flags are read while it runs (in the background).
      await new Promise((r) => setTimeout(r, 1500));

      // Closed by hand: Claude Code exits, the tmux session stays at a shell.
      execFileSync("tmux", ["-L", lab, "send-keys", "-t", "=pm:", "quit", "Enter"]);
      const closed = await waitFor(live, (r) => r.find((x) => x.name === "pm")?.claude === false);
      expect(closed.find((x) => x.name === "pm")).toMatchObject({ running: true, claude: false, state: "stopped", native: { resumes: "own" } });

      const st = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/start`, headers: b.headers(), payload: { source: "lab", session: "pm" } });
      expect(st.json()).toEqual({ restarted: false, resumes: "own", launch: ["--agent pm"], launchKnown: true, hooks: false });
      const again = `ARGS[--resume ${ID} --agent pm]`;
      expect(await waitFor(() => pane(lab, "pm"), (x) => x.includes(again))).toContain(again);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 40_000);

  it("lists the accounts signed in there, signs another one in, and moves orch to it with the same conversation and its agent channel", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "aic-acct-"));
    const work = path.join(home, "code", "app");
    await mkdir(path.join(home, ".local", "bin"), { recursive: true });
    await mkdir(work, { recursive: true });
    // Two signed-in accounts (stand-in files), and orch's conversation under the default one.
    for (const [dir, json, email] of [[".claude", ".claude.json", "a@example.com"], [".claude-b", ".claude-b/.claude.json", "b@example.com"]] as const) {
      await mkdir(path.join(home, dir, "projects", "-app"), { recursive: true });
      await writeFile(path.join(home, dir, ".credentials.json"), "{}");
      await writeFile(path.join(home, json), `{\n  "oauthAccount": {\n    "emailAddress": "${email}"\n  }\n}\n`);
    }
    await writeFile(path.join(home, ".claude", "projects", "-app", `${ID}.jsonl`), '{"type":"user"}\n');
    await writeFile(
      path.join(home, ".local", "bin", "claude"),
      `#!/bin/sh\nc="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"\n[ "$1" = mcp ] && { echo "$c|$*" >> "$HOME/calls"; exit 0; }\n[ "$1" = auth ] && { echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'; exit 0; }\nmkdir -p "$c/sessions"\nprintf '{"pid":%s,"sessionId":"${ID}"}' $$ > "$c/sessions/$$.json"\necho "Claude Code ARGS[$*] CFG[$c]"\nwhile IFS= read -r l; do echo "got[$l]"; done\n`,
    );
    await chmod(path.join(home, ".local", "bin", "claude"), 0o755);
    const lab = `aic-acct-${process.pid}`;
    const own = `aic-acct-own-${process.pid}`;
    sockets.push(lab, own);
    execFileSync("tmux", ["-L", lab, "new-session", "-d", "-s", "orch", "-x", "120", "-y", "30", "-c", work, "sh", "-c", `"$HOME/.local/bin/claude"; sh`], { env: { ...process.env, HOME: home } });
    try {
      s = await startServer({ direct: { commanderSocket: own, binaries: { sessionClaude: path.join(home, ".local", "bin", "claude") } } });
      await s.app.listen({ port: 0, host: "127.0.0.1" });
      const b = await login(s.app);
      const p = await createProject(s.app, b, "alpha");
      expect((await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "lab", label: "Lab", kind: "local", socket: lab, projectId: p.id }] } })).statusCode).toBe(200);
      type Row = { name: string; running: boolean; native?: { resumes: string; account: string | null }; channel: { state: string } };
      const live = async () => ((await s!.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/live`, headers: b.headers() })).json() as { sessions: Row[] }).sessions;
      await waitFor(() => pane(lab, "orch"), (x) => /ARGS\[\]/.test(x));
      // GET /live only reads; the owner's reconcile connects it to the agent channel.
      const reconcile = async () => {
        await s!.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/channel/reconcile`, headers: b.headers() });
        return live();
      };
      const seen = await waitFor(reconcile, (r) => { const o = r.find((x) => x.name === "orch"); return o?.native?.account === ".claude" && o.channel.state === "connected"; });
      expect(seen.find((x) => x.name === "orch")).toMatchObject({ native: { resumes: "own", account: ".claude" }, channel: { state: "connected" } });

      const acc = await s.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/native/accounts?source=lab`, headers: b.headers() });
      expect(acc.json().accounts).toEqual([
        { config: ".claude", signedIn: true, email: "a@example.com" },
        { config: ".claude-b", signedIn: true, email: "b@example.com" },
      ]);

      // Sign a third account in: Claude Code's own sign-in in a session of its own, in its own folder.
      const si = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/signin`, headers: b.headers(), payload: { source: "lab", account: "c" } });
      expect(si.json()).toEqual({ session: "signin-c", config: ".claude-c" });
      expect(await waitFor(() => pane(lab, "signin-c"), (x) => x.includes("CFG["))).toContain(`ARGS[] CFG[${home}/.claude-c]`);
      expect((await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/signin`, headers: b.headers(), payload: { source: "lab", account: "../x" } })).statusCode).toBe(400);
      // Moving orch to another account is a recoverable operation now: switch.test.ts (every step and
      // failure) and switch-tmux.test.ts (end to end through tmux and the fixed lines). Here: this
      // stand-in is a shell script, not Claude Code's input box, so the switch is refused before anything changes.
      const sw = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/switch`, headers: b.headers(), payload: { source: "lab", session: "orch", account: ".claude-b" } });
      expect(sw.statusCode).toBe(202);
      const opId = (sw.json() as { operation: { id: string } }).operation.id;
      const op = await waitFor(
        async () => ((await s!.app.inject({ method: "GET", url: `/api/direct/switch/${opId}`, headers: b.headers() })).json() as { operation: { step: string; failure?: { reason: string } } }).operation,
        (o) => o.step === "failed" || o.step === "refused" || o.step === "committed",
      );
      expect(op.step).toBe("refused");
      const after = await live();
      expect(after.find((x) => x.name === "orch")?.native?.account).toBe(".claude");
      expect(after.find((x) => x.name === "signin-c")?.native).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 40_000);
});
