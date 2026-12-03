import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProject, login, startServer, type TestServer } from "./helpers";

/*
 * SIMULATED RUNTIME. The account switch end to end through real tmux, Commander's real fixed shell
 * lines (auth status, process snapshot, park, transfer, launch) and the real Agent Channel, with a
 * stand-in for the `claude` command. The stand-in answers `auth status` from marker files, takes its channel
 * setting from `--mcp-config` (its headersHelper), registers its process like Claude Code does (~/.claude*\/sessions/<pid>.json), calls the
 * channel with its token, and draws an idle input box. It proves the mechanics, not that a real Claude
 * account or conversation continues: that is in scripts/canary-switch.ts with the real CLI.
 */

const hasTmux = (() => {
  try {
    execFileSync("tmux", ["-V"]);
    execFileSync("python3", ["-V"]);
    return true;
  } catch {
    return false;
  }
})();

const ID = "5b1d7c2e-4f3a-4b8c-9d0e-1f2a3b4c5d6e";
const STANDIN = `#!/usr/bin/env node
// Stand-in for the claude command (simulated runtime, see the top of switch-tmux.test.ts).
const fs = require("node:fs");
const path = require("node:path");
const a = process.argv.slice(2);
const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, ".claude");
const has = (f) => fs.existsSync(path.join(cfg, f));
if (a[0] === "auth" && a[1] === "status") {
  const s = has("inherited") ? { loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" } : has(".credentials.json") ? { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" } : { loggedIn: false, authMethod: "none", apiProvider: "firstParty" };
  process.stdout.write(JSON.stringify(s) + "\\n");
  process.exit(0);
}
if (a[0] === "mcp") process.exit(0);
const sid = a[a.indexOf("--resume") + 1];
fs.mkdirSync(path.join(cfg, "sessions"), { recursive: true });
const me = path.join(cfg, "sessions", process.pid + ".json");
fs.writeFileSync(me, JSON.stringify({ pid: process.pid, sessionId: sid }));
process.on("SIGHUP", () => { try { fs.unlinkSync(me); } catch {} process.exit(0); });
process.on("SIGTERM", () => { try { fs.unlinkSync(me); } catch {} process.exit(0); });
const projects = path.join(cfg, "projects");
for (const d of fs.existsSync(projects) ? fs.readdirSync(projects) : []) {
  const f = path.join(projects, d, sid + ".jsonl");
  if (fs.existsSync(f)) fs.appendFileSync(f, JSON.stringify({ turn: "resumed in " + path.basename(cfg) }) + "\\n");
}
// Its own channel setting from the start line (--mcp-config): the bearer from its headersHelper, as Claude Code does.
const mi = a.indexOf("--mcp-config");
if (mi >= 0) {
  const c = JSON.parse(a[mi + 1]).mcpServers.commander;
  let h = {};
  try { h = JSON.parse(require("node:child_process").execSync(c.headersHelper, { shell: "/bin/sh" }).toString()); } catch {}
  fetch(c.url, { method: "POST", headers: { ...h, "content-type": "application/json" }, body: "{}" }).catch(() => {});
}
process.stdout.write(" Claude Code (stand-in)\\n" + "─".repeat(40) + "\\n❯ \\n" + "─".repeat(40) + "\\n  ? for shortcuts\\n");
setInterval(() => {}, 1000);
`;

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

describe.skipIf(!hasTmux)("account switch through tmux (stand-in claude: simulated runtime)", () => {
  it("switches orch A -> B with the same conversation, flags and channel; refuses a target that is not signed in", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "aic-sw-"));
    const home = path.join(base, "home");
    const repo = path.join(base, "repos", "app");
    await mkdir(path.join(home, ".local", "bin"), { recursive: true });
    await mkdir(repo, { recursive: true });
    await writeFile(path.join(home, ".local", "bin", "claude"), STANDIN);
    await chmod(path.join(home, ".local", "bin", "claude"), 0o755);
    const slug = repo.replace(/[^A-Za-z0-9]/g, "-");
    await mkdir(path.join(home, ".claude", "projects", slug, ID, "subagents"), { recursive: true });
    await writeFile(path.join(home, ".claude", "projects", slug, `${ID}.jsonl`), '{"turn":"one"}\n');
    await writeFile(path.join(home, ".claude", "projects", slug, ID, "subagents", "agent-1.jsonl"), "{}\n");
    await writeFile(path.join(home, ".claude", ".credentials.json"), "{}");
    await mkdir(path.join(home, ".claude-b"), { recursive: true });
    await writeFile(path.join(home, ".claude-b", ".credentials.json"), "{}");
    await mkdir(path.join(home, ".claude-c"), { recursive: true }); // not signed in
    const sock = `aic-sw-${process.pid}`;
    sockets.push(sock);
    // orch, as the owner started it: default account, a model flag.
    const env = { ...process.env, HOME: home };
    execFileSync("tmux", ["-L", sock, "new-session", "-d", "-s", "orch", "-x", "120", "-y", "30", "-c", repo, `PATH="$HOME/.local/bin:$PATH"; exec claude --resume ${ID} --model opus`], { env });
    try {
      // The channel address Commander hands to sessions comes from its configured host and port.
      const port = await new Promise<number>((res) => {
        const srv = net.createServer().listen(0, "127.0.0.1", () => {
          const p0 = (srv.address() as AddressInfo).port;
          srv.close(() => res(p0));
        });
      });
      s = await startServer({ config: { workspaceRoots: [path.join(base, "repos")], host: "127.0.0.1", port } });
      const b = await login(s.app);
      const p = await createProject(s.app, b, "alpha");
      await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/workspace`, headers: b.headers(), payload: { location: { kind: "local", path: repo } } });
      await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "lab", label: "Lab", kind: "local", socket: sock, projectId: p.id }] } });
      await s.app.listen({ port, host: "127.0.0.1" });
      const url = `http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}/agent-channel/mcp`;
      // Connect orch to the channel (its token in its own token file in the default account, as Commander writes it).
      const conn = (await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/channel`, headers: b.headers(), payload: { source: "lab", session: "orch", name: "orch" } })).json() as { token: string };
      await writeFile(path.join(home, ".claude", "commander-channel-orch.token"), conn.token);
      // Commander remembers orch and reads its conversation id from its process.
      for (let i = 0; i < 40; i++) {
        await s.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/live`, headers: b.headers() });
        if (execFileSync("tmux", ["-L", sock, "show-options", "-v", "-t", "=orch:", "@achan-sid"]).toString().includes(ID)) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      const switchTo = async (account: string) => {
        const r = await s!.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/switch`, headers: b.headers(), payload: { source: "lab", session: "orch", account } });
        expect(r.statusCode).toBe(202);
        const id = (r.json() as { operation: { id: string } }).operation.id;
        let last: unknown = null;
        for (let i = 0; i < 200; i++) {
          const op = (await s!.app.inject({ method: "GET", url: `/api/direct/switch/${id}`, headers: b.headers() })).json() as { operation: { step: string; failure?: { reason: string }; history: Array<{ step: string; outcome: string; detail: string }> } };
          last = op.operation.history.slice(-3);
          if (["committed", "failed", "refused", "rolled_back"].includes(op.operation.step)) return op.operation;
          await new Promise((res) => setTimeout(res, 250));
        }
        throw new Error(`switch did not finish: ${JSON.stringify(last)} pane=${execFileSync("tmux", ["-L", sock, "capture-pane", "-p", "-t", "=orch:"]).toString().slice(-300)}`);
      };
      const pidBefore = execFileSync("tmux", ["-L", sock, "display-message", "-p", "-t", "=orch:", "#{pane_pid}"]).toString().trim();

      // Refused: the target is not signed in. orch keeps running, untouched.
      const refused = await switchTo(".claude-c");
      expect(refused.step).toBe("refused");
      expect(refused.failure?.reason).toMatch(/not signed in/);
      expect(execFileSync("tmux", ["-L", sock, "display-message", "-p", "-t", "=orch:", "#{pane_pid}"]).toString().trim()).toBe(pidBefore);

      // A message from the owner while it switches is held, not lost.
      const ok = await switchTo(".claude-b");
      expect(ok.step, JSON.stringify(ok.history.slice(-4))).toBe("committed");
      const target = path.join(home, ".claude-b", "projects", slug, `${ID}.jsonl`);
      // The whole conversation so far (including the source runtime's last turn), then the target's own turn.
      expect(await readFile(target, "utf8")).toBe('{"turn":"one"}\n{"turn":"resumed in .claude"}\n{"turn":"resumed in .claude-b"}\n');
      expect(existsSync(path.join(home, ".claude-b", "projects", slug, ID, "subagents", "agent-1.jsonl"))).toBe(true);
      // The source copy is kept (recoverable), unchanged.
      expect(await readFile(path.join(home, ".claude", "projects", slug, `${ID}.jsonl`), "utf8")).toBe('{"turn":"one"}\n{"turn":"resumed in .claude"}\n');
      // The new process: same conversation, account B, the same flag, no shell after it.
      const cmdline = execFileSync("sh", ["-c", `tr '\\000' ' ' < /proc/$(tmux -L ${sock} display-message -p -t =orch: '#{pane_pid}')/cmdline`]).toString();
      expect(cmdline).toContain(`--resume ${ID} --model opus`);
      // Its own channel setting on its start line, the token in B's token file (never on the line).
      expect(cmdline).toContain(`--mcp-config {"mcpServers":{"commander":{"type":"http","url":"${url}"`);
      expect(cmdline).not.toContain("acht_");
      expect(execFileSync("tmux", ["-L", sock, "show-environment", "-g"]).toString()).not.toContain("CLAUDE_CONFIG_DIR=");
      expect(existsSync(path.join(home, ".claude-b", "sessions"))).toBe(true);
      // The old token no longer works; the new one (installed in B) does.
      expect((await fetch(url, { method: "POST", headers: { authorization: `Bearer ${conn.token}`, "content-type": "application/json" }, body: "{}" })).status).toBe(401);
      const newToken = (await readFile(path.join(home, ".claude-b", "commander-channel-orch.token"), "utf8")).trim();
      expect(newToken).not.toBe(conn.token);
      expect((await fetch(url, { method: "POST", headers: { authorization: `Bearer ${newToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status).toBe(200);
      const agents = (await s.app.inject({ method: "GET", url: `/api/comms/projects/${p.id}/agents`, headers: b.headers() })).json() as { agents: Array<{ name: string; binding: { account: string; state: string; generation: number } }> };
      expect(agents.agents.find((a) => a.name === "orch")?.binding).toMatchObject({ account: ".claude-b", state: "active" });
      // When Claude Code exits, the pane ends with it: no shell is left to type into.
      execFileSync("sh", ["-c", `kill $(tmux -L ${sock} display-message -p -t =orch: '#{pane_pid}')`]);
      await new Promise((r) => setTimeout(r, 500));
      expect(() => execFileSync("tmux", ["-L", sock, "has-session", "-t", "=orch"], { stdio: "ignore" })).toThrow();
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }, 60_000);
});
