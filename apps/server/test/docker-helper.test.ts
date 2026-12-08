import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ACCOUNTS_COMMAND, ACTIVITY_COMMAND, aliveCommand, hookToken, authCommand, mcpCheckCommand, PROCS_COMMAND, LIST_FORMAT, runCommand, sidCommand, snapCommand, tmuxArgv, xferCommand } from "../src/direct/tmux";
import { IMPORT_COMMAND, MEMORY_COMMAND } from "../src/direct/service";
import { createProject, login, startServer, type TestServer } from "./helpers";

/*
 * The root docker helper (deploy/account/docker-helper.py) end to end, without docker: a stand-in
 * "docker" runs the tmux command line locally, and a small listener plays systemd's Accept=yes
 * (one helper process per connection, the connection as its stdin). The helper insists on a
 * root-owned config and checks the caller's uid, so this part runs only as root.
 */
const HELPER = fileURLToPath(new URL("../../../deploy/account/docker-helper.py", import.meta.url));
const CLIENT = fileURLToPath(new URL("../src/direct/docker-client.py", import.meta.url));
const canRun = (() => {
  try {
    execFileSync("tmux", ["-V"]);
    execFileSync("python3", ["-V"]);
    return process.getuid?.() === 0;
  } catch {
    return false;
  }
})();

let s: TestServer | null = null;
let listener: net.Server | null = null;
const procs: ChildProcess[] = [];
const sockets: string[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  listener?.close();
  listener = null;
  for (const p of procs.splice(0)) p.kill();
  for (const sock of sockets.splice(0)) {
    try {
      execFileSync("tmux", ["-L", sock, "kill-server"], { stdio: "ignore" });
    } catch {
      /* gone */
    }
  }
});

describe("docker helper: argv", () => {
  it("goes through the helper client instead of sudo when the source says so", () => {
    const bin = { tmux: "tmux", docker: "/usr/bin/docker", helper: ["/usr/bin/python3", "/x/docker-client.py", "/run/h.sock"] };
    expect(tmuxArgv({ kind: "docker", container: "lane1", user: "dev", socket: "tmux", helper: true }, bin, ["attach-session", "-t", "=orch"], true)).toEqual([
      "/usr/bin/python3", "/x/docker-client.py", "/run/h.sock", "-t", "-u", "dev", "lane1", "tmux", "-u", "-L", "tmux", "attach-session", "-t", "=orch",
    ]);
  });
});

describe.skipIf(!canRun)("docker helper: reaches tmux in an allowed container, refuses everything else", () => {
  it("lists, attaches and delivers through the helper; refuses other containers and commands", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "aic-dh-"));
    const lab = `aic-dh-${process.pid}`;
    const own = `aic-dh-own-${process.pid}`;
    sockets.push(lab, own);
    // Stand-in docker: `docker exec [-it] [-u U] [-e E] CONTAINER tmux [-L x] ARGS` -> `tmux -L lab ARGS`.
    const fake = path.join(dir, "docker");
    await writeFile(
      fake,
      `#!/bin/sh\n[ "$1" = exec ] && shift\nwhile [ $# -gt 0 ]; do case "$1" in -it) shift;; -u|-e) shift 2;; *) break;; esac; done\nshift 2\n[ "$1" = -u ] && shift\n[ "$1" = -L ] && shift 2\nexec tmux -L ${lab} "$@"\n`,
    );
    await chmod(fake, 0o755);
    const conf = path.join(dir, "helper.conf");
    await writeFile(conf, `account root\ndocker ${fake}\nchannel https://ai.example/agent-channel/mcp\ncontainer lane1\n`);
    await chmod(conf, 0o644);
    const sockPath = path.join(dir, "helper.sock");
    listener = net.createServer({ pauseOnConnect: true }, (c) => {
      const p = spawn("python3", [HELPER, conf], { stdio: [c, "ignore", "inherit"] });
      procs.push(p);
      p.on("exit", () => c.destroy());
    });
    await new Promise<void>((r) => listener!.listen(sockPath, r));

    execFileSync("tmux", ["-L", lab, "new-session", "-d", "-s", "orch", "-x", "120", "-y", "30", "sh", "-c", `while IFS= read -r l; do echo "orch-got[$l]"; done`]);
    s = await startServer({ direct: { commanderSocket: own, binaries: { helperSocket: sockPath } } });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const put = await s.app.inject({
      method: "PUT",
      url: "/api/direct/sources",
      headers: b.headers(),
      payload: { sources: [{ id: "lane1", label: "lane1", kind: "docker", container: "lane1", socket: "tmux", helper: true, projectId: p.id }] },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().sources[0].setup).toMatch(/docker-access\.sh lane1$/);
    const both = await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "x", label: "x", kind: "docker", container: "lane1", sudo: true, helper: true }] } });
    expect(both.statusCode).toBe(400);

    // Listing goes through the helper.
    const view = (await s.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}`, headers: b.headers() })).json() as {
      sources: Array<{ id: string; error?: string; sessions: Array<{ name: string }> }>;
    };
    const src = view.sources.find((x) => x.id === "lane1")!;
    expect(src.error).toBeUndefined();
    expect(src.sessions.map((x) => x.name)).toEqual(["orch"]);

    // Attaching: a real terminal through the helper (keys in, screen out).
    await s.app.listen({ port: 0, host: "127.0.0.1" });
    const url = `http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}`;
    const att = (await s.app.inject({ method: "POST", url: "/api/direct/attach", headers: b.headers(), payload: { source: "lane1", session: "orch", cols: 100, rows: 25, projectId: p.id } })).json() as { id: string };
    const ac = new AbortController();
    const stream = await fetch(`${url}/api/direct/attach/${att.id}/stream`, { headers: { cookie: b.cookie }, signal: ac.signal });
    const reader = stream.body!.getReader();
    const dec = new TextDecoder();
    let raw = "";
    let screen = "";
    let sent = false;
    const t0 = Date.now();
    try {
      while (!/orch-got\[through the helper\]/.test(screen) && Date.now() - t0 < 10_000) {
        const { value, done } = await reader.read();
        if (done) break;
        raw += dec.decode(value, { stream: true });
        let i: number;
        while ((i = raw.indexOf("\n\n")) >= 0) {
          const ev = raw.slice(0, i);
          raw = raw.slice(i + 2);
          if (ev.startsWith("data: ")) screen += Buffer.from(ev.slice(6), "base64").toString("utf8");
        }
        if (!sent && screen.length > 0) {
          sent = true;
          await s.app.inject({ method: "POST", url: `/api/direct/attach/${att.id}/input`, headers: b.headers(), payload: { data: "through the helper\r" } });
        }
      }
    } finally {
      ac.abort();
    }
    expect(screen).toContain("orch-got[through the helper]");
    await s.app.inject({ method: "DELETE", url: `/api/direct/attach/${att.id}`, headers: b.headers() });

    // The helper refuses a container that is not allowed, and any tmux command Commander does not build.
    // Async: the stand-in systemd listener runs in this same process and must keep accepting.
    const run = (args: string[]) =>
      new Promise<{ code: number; out: string }>((resolve) => {
        const c = execFile("python3", [CLIENT, sockPath, ...args], { timeout: 10_000 }, (err, stdout, stderr) =>
          resolve(err ? { code: typeof err.code === "number" ? err.code : -1, out: String(stderr) } : { code: 0, out: String(stdout) }),
        );
        c.stdin?.end();
      });
    expect(await run(["lane2", "tmux", "list-sessions", "-F", "#{session_name}"])).toMatchObject({ code: 126, out: expect.stringMatching(/not allowed/) });
    expect(await run(["lane1", "tmux", "kill-server"])).toMatchObject({ code: 126, out: expect.stringMatching(/only Commander's own tmux commands/) });
    expect(await run(["lane1", "tmux", "send-keys", "-t", "=orch:", "echo hi", "Enter"])).toMatchObject({ code: 126 });
    // The owner's answer to a waiting question: one option number or navigation key, nothing else.
    expect(await run(["lane1", "tmux", "send-keys", "-t", "=orch:", "2"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "send-keys", "-t", "=orch:", "Escape"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "send-keys", "-t", "=orch:", "y"])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "send-keys", "-t", "=orch:", "12"])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "send-keys", "-t", "=orch:", "C-c"])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-connect", "-c", "/tmp", "-t", "=orch:", "id"])).toMatchObject({ code: 126 });
    // Formats can run commands (#(...)): only Commander's exact list format passes.
    expect(await run(["lane1", "tmux", "list-sessions", "-F", "#(id)"])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "list-sessions", "-F", "#{session_name}"])).toMatchObject({ code: 126 });
    expect((await run(["lane1", "tmux", "list-sessions", "-F", LIST_FORMAT])).out).toMatch(/^orch\t/);
    expect((await run(["lane1", "tmux", "-u", "-L", "tmux", "list-sessions", "-F", LIST_FORMAT])).out).toMatch(/^orch\t/);
    expect(await run(["lane1", "tmux", "-u", "-u", "list-sessions", "-F", LIST_FORMAT])).toMatchObject({ code: 126 });
    // set-buffer text always follows "--" and never ends a tmux command with ";".
    expect(await run(["lane1", "tmux", "set-buffer", "-b", "achan-0123456789ab", "x"])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "set-buffer", "-b", "achan-0123456789ab", "--", "x;"])).toMatchObject({ code: 126 });
    // The channel line: the session's own token file (no shared setting in the folder), only for the session it runs in.
    const TOK = `acht_${"A".repeat(43)}`;
    const connect = (name: string, config = ".claude") =>
      `PATH="$HOME/.local/bin:$PATH"; ${config === ".claude" ? "" : `export CLAUDE_CONFIG_DIR="$HOME/${config}"; `}claude mcp remove --scope local commander >/dev/null 2>&1; (umask 077; mkdir -p "$HOME/${config}" && printf '%s' '${TOK}' > "$HOME/${config}/commander-channel-${name}.token") 2>/dev/null; tmux set-option -g @achan-ok $?`;
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-connect", "-c", "/tmp", "-t", "=orch:", connect("orch")])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-connect", "-c", "/tmp", "-t", "=orch:", connect("orch", ".claude-b")])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-connect", "-c", "/tmp", "-t", "=orch:", connect("tl")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-connect", "-c", "/tmp", "-t", "=orch:", connect("orch").replace("umask 077; ", "umask 000; ")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-connect", "-c", "/tmp", "-t", "=orch:", connect("orch").replace(/^PATH=\S+ /, "")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-connect", "-c", "/tmp", "-t", "=orch:", connect("orch").replace("2>/dev/null; tmux", "2>/dev/null; id; tmux")])).toMatchObject({ code: 126 });
    // The start line with Commander's hooks: Commander's own address only, for the session it starts in.
    // (Run against "tl", which does not exist here: passed through = not 126; refused by the helper = 126.)
    const hooked = runCommand({ id: "0f0f0f0f-1111-2222-3333-444444444444", config: ".claude" }, ".claude", [["--agent", "team-lead"]], { url: "https://ai.example/agent-channel/hooks", name: "tl" }, { url: "https://ai.example/agent-channel/mcp", name: "tl" });
    expect((await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=tl:", "-c", "/tmp", hooked])).code).not.toBe(126);
    expect(await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=orch:", "-c", "/tmp", hooked])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=tl:", "-c", "/tmp", hooked.replaceAll("https://ai.example/", "https://evil.example/")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=tl:", "-c", "/tmp", hooked.replace('"timeout":10', '"timeout":10,"x":1')])).toMatchObject({ code: 126 });
    // The channel setting alone (hooks off), and never another session's token file or another address.
    const ownLine = runCommand({ id: "0f0f0f0f-1111-2222-3333-444444444444", config: ".claude" }, ".claude", [], undefined, { url: "https://ai.example/agent-channel/mcp", name: "tl" });
    expect((await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=tl:", "-c", "/tmp", ownLine])).code).not.toBe(126);
    expect(await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=tl:", "-c", "/tmp", ownLine.replace("commander-channel-tl.token", "commander-channel-orch.token")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=tl:", "-c", "/tmp", ownLine.replace("https://ai.example/", "https://evil.example/")])).toMatchObject({ code: 126 });
    // Auto-memory off in the session's folder: only Commander's exact line (the same in TS and Python).
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-memory", "-c", "/tmp", "-t", "=orch:", MEMORY_COMMAND])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-memory", "-c", "/tmp", "-t", "=orch:", `${MEMORY_COMMAND}; id`])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-memory", "-c", "/tmp", "-t", "=orch:", "id"])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-import", "-c", "/tmp", "-t", "=orch:", IMPORT_COMMAND])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-import", "-c", "/tmp", "-t", "=orch:", MEMORY_COMMAND])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "show-buffer", "-b", "achan-00000000cafe"])).not.toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "show-buffer", "-b", "achan-0123456789ab"])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "show-options", "-gv", "@achan-imp"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "show-options", "-gv", "@achan-mem"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "set-option", "-gu", "@achan-mem"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "set-option", "-g", "@achan-mem", "0"])).toMatchObject({ code: 126 });
    expect((await run(["lane1", "tmux", "capture-pane", "-p", "-J", "-t", "=orch:", "-S", "-20"])).out).toContain("orch-got[through the helper]");
    // With styles (-e) only as the first option; nothing else may be added.
    expect((await run(["lane1", "tmux", "capture-pane", "-e", "-p", "-J", "-t", "=orch:", "-S", "-60"])).code).toBe(0);
    expect(await run(["lane1", "tmux", "capture-pane", "-p", "-e", "-J", "-t", "=orch:", "-S", "-60"])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "capture-pane", "-e", "-e", "-p", "-J", "-t", "=orch:", "-S", "-60"])).toMatchObject({ code: 126 });
    // Start/Restart (owner's buttons): only the exact session-id line for that session, and the exact Claude Code start line.
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-sid", "-t", "=orch:", sidCommand("orch")])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-sid", "-t", "=orch:", sidCommand("tl")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "show-options", "-v", "-t", "=orch:", "@achan-sid"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "set-option", "-u", "-t", "=orch:", "@other"])).toMatchObject({ code: 126 });
    const start = runCommand({ id: "0f0f0f0f-1111-2222-3333-444444444444", config: ".claude" });
    expect(await run(["lane1", "tmux", "new-session", "-d", "-s", "tl", "-c", "/tmp", `${start}; id`])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=orch:", "-c", "/tmp", "sh"])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-session", "-d", "-s", "tl", "-c", "/tmp", start])).toMatchObject({ code: 0 });
    try {
      execFileSync("tmux", ["-L", lab, "kill-session", "-t", "=tl"], { stdio: "ignore" });
    } catch {
      /* exec claude: with no claude in this stand-in the session ends by itself (no shell is left) */
    }
    // Accounts: the fixed list line; a sign-in session only for its own account folder; switching copies only the conversation.
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-accounts", "-t", "=orch:", ACCOUNTS_COMMAND])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-accounts", "-t", "=orch:", `${ACCOUNTS_COMMAND}; id`])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-session", "-d", "-s", "signin-c", "-c", "/tmp", runCommand("signin", ".claude-d")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-session", "-d", "-s", "signin-c", "-c", "/tmp", runCommand("signin", ".claude-c")])).toMatchObject({ code: 0 });
    try {
      execFileSync("tmux", ["-L", lab, "kill-session", "-t", "=signin-c"], { stdio: "ignore" });
    } catch {
      /* it may have ended by itself: this stand-in has no claude */
    }
    // Account switch steps: each fixed line exactly, nothing wider (no shell after Claude Code, no free flags).
    const id = "0f0f0f0f-1111-2222-3333-444444444444";
    const relaunch = runCommand({ id, config: ".claude-b" }, ".claude", [["--model", "opus"], ["--allowedTools", "Bash(git status) mcp__commander__check_inbox"]]);
    expect(relaunch).not.toMatch(/SHELL|exec "\$\{/);
    expect(await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=orch:", "-c", "/tmp", `${relaunch}; exec sh`])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=orch:", "-c", "/tmp", relaunch.replace("'opus'", "'opus;id'")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=orch:", "-c", "/tmp", relaunch.replace("--model", "--mcp-config")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=orch:", "-c", "/tmp", relaunch.replace("env -u ANTHROPIC_API_KEY ", "env ")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-auth", "-t", "=orch:", authCommand(".claude-b")])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-auth", "-t", "=orch:", authCommand(".claude-b").replace("auth status", "auth logout")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-snap", "-t", "=orch:", snapCommand("orch")])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-snap", "-t", "=orch:", snapCommand("tl")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "show-options", "-v", "-t", "=orch:", "@achan-snap"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-xfer", "-t", "=orch:", xferCommand(id, ".claude", ".claude-b")])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-xfer", "-t", "=orch:", xferCommand(id, ".claude", ".claude-b").replace("cp -p ", "mv ")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "show-options", "-gv", "@achan-xfer"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "show-buffer", "-b", "achan-00000000a0f0"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "respawn-pane", "-k", "-t", "=orch:", "-c", "/tmp", "exec sleep 99"])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-alive", "-t", "=orch:", aliveCommand(4242)])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-alive", "-t", "=orch:", aliveCommand(4242).replace("grep -q claude", "kill -9 4242; grep -q claude")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "show-options", "-gv", "@achan-alive"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-procs", "-t", "=orch:", PROCS_COMMAND])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-procs", "-t", "=orch:", `${PROCS_COMMAND}; id`])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "show-options", "-gv", "@achan-procs"])).toMatchObject({ code: 0 });
    // The live agent tree: only the exact read-only line, nothing appended or changed.
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-act", "-t", "=orch:", ACTIVITY_COMMAND])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-act", "-t", "=orch:", `${ACTIVITY_COMMAND}; id`])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-act", "-t", "=orch:", ACTIVITY_COMMAND.replace("tail -n 40", "cat")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "show-options", "-gv", "@achan-act"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "set-option", "-gu", "@achan-act"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "show-buffer", "-b", "achan-00000000ac71"])).toMatchObject({ code: expect.any(Number) });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-mcpck", "-c", "/tmp", "-t", "=orch:", mcpCheckCommand(".claude-b", "orch")])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-mcpck", "-c", "/tmp", "-t", "=orch:", mcpCheckCommand(".claude-b", "orch").replace("2>/dev/null)", "2>/dev/null; id)")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-mcpck", "-c", "/tmp", "-t", "=orch:", mcpCheckCommand(".claude-b", "orch").replace("sha256sum", "cat")])).toMatchObject({ code: 126 });
    expect(await run(["lane1", "tmux", "show-options", "-gv", "@achan-mcpck"])).toMatchObject({ code: 0 });
    expect(await run(["lane1", "tmux", "new-window", "-d", "-n", "achan-connect", "-c", "/tmp", "-t", "=orch:", connect("orch", ".claude-b")])).toMatchObject({ code: 0 });

    // A source saved with sudo (before the helper existed) goes through the helper by itself, and
    // everything the helper refuses is fixed by one root command.
    const old = await s.app.inject({
      method: "PUT",
      url: "/api/direct/sources",
      headers: b.headers(),
      payload: { sources: [{ id: "lane1", label: "lane1", kind: "docker", container: "lane1", socket: "tmux", sudo: true }, { id: "glm1", label: "glm1", kind: "docker", container: "glm1", sudo: true }] },
    });
    expect(old.statusCode).toBe(200);
    const live = (await s.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/live`, headers: b.headers() })).json() as {
      sources: Array<{ id: string; state: string; sudoers?: string }>;
      sessions: Array<{ source: string; name: string }>;
      fix: { command: string; sources: string[] } | null;
    };
    expect(live.sessions.filter((x) => x.source === "lane1").map((x) => x.name)).toEqual(["orch"]);
    expect(live.sources.find((x) => x.id === "glm1")).toMatchObject({ state: "error" });
    expect(live.sources.find((x) => x.id === "glm1")?.sudoers).toBeUndefined();
    expect(live.fix).toMatchObject({ sources: ["glm1"], command: expect.stringMatching(/^bash \S+docker-access\.sh glm1$/) });
    await rm(dir, { recursive: true, force: true });
  }, 40_000);

  it("finds sessions in the containers root allowed, under any login user, and never probes or lists the others", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "aic-dh2-"));
    const lab = `aic-dh2-${process.pid}`;
    const own = `aic-dh2-own-${process.pid}`;
    sockets.push(`${lab}-1000`, `${lab}-root`, own);
    // Stand-in docker: one tmux server per container user (root by default), like real containers.
    const fake = path.join(dir, "docker");
    const log = path.join(dir, "docker.log");
    await writeFile(
      fake,
      `#!/bin/sh\necho "$*" >> ${log}\n[ "$1" = exec ] && shift\nu=root\nwhile [ $# -gt 0 ]; do case "$1" in -it) shift;; -u) u="$2"; shift 2;; -e) shift 2;; *) break;; esac; done\nshift 2\n[ "$1" = -u ] && shift\n[ "$1" = -L ] && shift 2\nexec tmux -L ${lab}-$u "$@"\n`,
    );
    await chmod(fake, 0o755);
    const conf = path.join(dir, "helper.conf");
    await writeFile(conf, `account root\ndocker ${fake}\nchannel https://ai.example/agent-channel/mcp\ncontainer lane1\n`);
    await chmod(conf, 0o644);
    const sockPath = path.join(dir, "helper.sock");
    listener = net.createServer({ pauseOnConnect: true }, (c) => {
      const p = spawn("python3", [HELPER, conf], { stdio: [c, "ignore", "inherit"] });
      procs.push(p);
      p.on("exit", () => c.destroy());
    });
    await new Promise<void>((r) => listener!.listen(sockPath, r));
    // orch runs as uid 1000 inside lane1; the container's default user has no tmux server.
    execFileSync("tmux", ["-L", `${lab}-1000`, "new-session", "-d", "-s", "orch", "-x", "120", "-y", "30", "sh", "-c", "echo Claude Code; sleep 60"]);
    // These tests run as root, where Commander would use docker directly: force the helper path.
    process.env.AICOMMANDER_DIRECT_DOCKER = "helper";
    try {
      s = await startServer({ direct: { commanderSocket: own, binaries: { helperSocket: sockPath, helperConf: conf } } });
    } finally {
      delete process.env.AICOMMANDER_DIRECT_DOCKER;
    }
    const b = await login(s.app);
    const p = await createProject(s.app, b, "plus");
    // lane1 itself is not linked; the project links CI containers by name and glm1 (not allowed yet).
    const links = ["pi-ci-1-1795808612", "pi-ci-1-1795808612-pg", "glm1"].map((name) => ({ source: "bridge:local", kind: "container", name }));
    expect((await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/containers`, headers: b.headers(), payload: { links } })).statusCode).toBe(200);
    const live = async (pid: string) =>
      (await s!.app.inject({ method: "GET", url: `/api/direct/projects/${pid}/live`, headers: b.headers() })).json() as {
        sources: Array<{ id: string; label: string; state: string }>;
        sessions: Array<{ source: string; name: string }>;
        fix: { command: string; sources: string[] } | null;
      };
    // A source saved earlier that looks in the wrong place (another socket) does not hide the search.
    const saved = await s.app.inject({
      method: "PUT",
      url: "/api/direct/sources",
      headers: b.headers(),
      payload: { sources: [{ id: "lane1", label: "lane1", kind: "docker", container: "lane1", socket: "elsewhere", sudo: true }] },
    });
    expect(saved.statusCode).toBe(200);
    const v = await live(p.id);
    expect(v.sessions.filter((x) => x.source !== "commander").map((x) => `${x.source}/${x.name}`)).toEqual(["auto-lane1-1000/orch"]);
    expect(v.sources.map((x) => x.id)).not.toContain("lane1");
    expect(v.sources.map((x) => x.label).filter((l) => /pi-ci/.test(l))).toEqual([]);
    expect(v.fix).toMatchObject({ sources: ["glm1"], command: expect.stringMatching(/^bash \S+docker-access\.sh glm1$/) });
    // Nothing but lane1 ever reached docker.
    const calls = (await import("node:fs")).readFileSync(log, "utf8");
    expect(calls).not.toMatch(/pi-ci|glm1/);
    // Once another project links lane1 by name, it belongs there.
    const q = await createProject(s.app, b, "other");
    await s.app.inject({ method: "PUT", url: `/api/projects/${q.id}/containers`, headers: b.headers(), payload: { links: [{ source: "bridge:local", kind: "container", name: "lane1" }] } });
    expect((await live(q.id)).sessions.map((x) => x.name)).toEqual(["orch"]);
    expect((await live(p.id)).sessions.filter((x) => x.source !== "commander")).toEqual([]);
    await rm(dir, { recursive: true, force: true });
  }, 40_000);
});

describe("hook token", () => {
  it("the helper derives exactly the hook token Commander does, and it is never the channel token", () => {
    let py: string;
    try {
      py = execFileSync("python3", ["-I", "-c", "import importlib.util,sys; s=importlib.util.spec_from_file_location('h', sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.hook_token(sys.argv[2]))", HELPER, `acht_${"B".repeat(43)}`]).toString().trim();
    } catch {
      return; // no python3 here
    }
    expect(py).toBe(hookToken(`acht_${"B".repeat(43)}`));
    expect(py).toMatch(/^achk_[A-Za-z0-9_-]{43}$/);
  });
});

describe("docker helper: an installed copy older than this Commander", () => {
  it("is named on the project screen with the one root command that updates it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "aic-dh-old-"));
    const sock = path.join(dir, "helper.sock");
    const installed = path.join(dir, "aicommander-docker-helper");
    await writeFile(sock, "");
    const code = await readFile(HELPER, "utf8");
    try {
      // Same code under another #! line (as docker-access.sh installs it): up to date.
      await writeFile(installed, `#!/usr/libexec/platform-python -I\n${code.slice(code.indexOf("\n") + 1)}`);
      s = await startServer({ direct: { commanderSocket: `aic-dh-old-${process.pid}`, binaries: { helperSocket: sock, helperPath: installed } } });
      const b = await login(s.app);
      const p = await createProject(s.app, b, "alpha");
      const live = async () => (await s!.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/live`, headers: b.headers() })).json() as { helperUpdate: string | null };
      expect((await live()).helperUpdate).toBeNull();
      await s.close();
      // An older copy: the root command that refreshes it.
      await writeFile(installed, `#!/usr/libexec/platform-python -I\n# older\n`);
      // A stand-in for the helper's client that is refused the way an older helper refuses a newer command.
      const refused = path.join(dir, "refused");
      await writeFile(refused, `#!/bin/sh\necho "docker helper refused: only Commander's own tmux commands are allowed" >&2\nexit 126\n`);
      await chmod(refused, 0o755);
      s = await startServer({ direct: { commanderSocket: `aic-dh-old-${process.pid}`, binaries: { helperSocket: sock, helperPath: installed, python: refused } } });
      const b2 = await login(s.app);
      const p2 = await createProject(s.app, b2, "beta");
      expect((await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b2.headers(), payload: { sources: [{ id: "lane1", label: "lane1", kind: "docker", container: "lane1", helper: true, projectId: p2.id }] } })).statusCode).toBe(200);
      const v = (await s.app.inject({ method: "GET", url: `/api/direct/projects/${p2.id}/live`, headers: b2.headers() })).json() as { helperUpdate: string | null; sources: Array<{ id: string; error?: string }> };
      expect(v.helperUpdate).toMatch(/^bash \S+\/deploy\/account\/docker-access\.sh --refresh$/);
      // Every refusal says why, with that same command.
      expect(v.sources.find((x) => x.id === "lane1")?.error).toContain(`older than this Commander version; run this once as root, then try again: ${v.helperUpdate}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

