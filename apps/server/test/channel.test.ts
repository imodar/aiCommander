import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { plainText } from "../src/channel/service";
import { hookToken } from "../src/direct/tmux";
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

async function mcp(url: string, token: string): Promise<Client> {
  const c = new Client({ name: "test-agent", version: "1.0.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}
const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;
const pane = (sock: string, name: string) => execFileSync("tmux", ["-L", sock, "capture-pane", "-p", "-J", "-t", `=${name}:`]).toString();
async function waitPane(sock: string, name: string, re: RegExp): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const p = pane(sock, name);
    if (re.test(p)) return p;
    await new Promise((r) => setTimeout(r, 150));
  }
  return pane(sock, name);
}

describe("agent channel: delivered text", () => {
  it("drops escape and other control characters, so a message cannot end the paste and type keys", () => {
    expect(plainText("run\x1b[201~/exit\rnow\ttab\r\nline\u009b")).toBe("run[201~/exit\nnow\ttab\nline");
  });
});

describe.skipIf(!hasTmux)("agent channel: native sessions talk to Commander and to each other", () => {
  it("connects sessions, delivers messages between them, keeps the shared log, and revokes tokens", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "aic-chan-"));
    const repo = path.join(base, "repos", "app");
    await mkdir(repo, { recursive: true });
    // Stand-in for claude: prints its arguments, then echoes every line it receives.
    const fake = path.join(base, "claude");
    await writeFile(fake, `#!/bin/sh\necho "ARGS[$*]"\nwhile IFS= read -r l; do echo "got[$l]"; done\n`);
    await chmod(fake, 0o755);
    const own = `aic-chan-${process.pid}-own`;
    const lab = `aic-chan-${process.pid}-lab`;
    sockets.push(own, lab);
    // An existing session Commander did not start ("orch" in a container, here a local tmux).
    execFileSync("tmux", ["-L", lab, "new-session", "-d", "-s", "tl", "-x", "80", "-y", "20", "sh"]);
    execFileSync("tmux", ["-L", lab, "new-session", "-d", "-s", "orch", "-x", "200", "-y", "40", "sh", "-c", `while IFS= read -r l; do echo "orch-got[$l]"; done`]);
    try {
      // Hooks for Commander-started sessions are opt-in on the server (off by default: typing stays direct).
      process.env.AICOMMANDER_DIRECT_HOOKS = "1";
      s = await startServer({ config: { workspaceRoots: [path.join(base, "repos")] }, orchestratorDefaults: { claudePath: fake }, direct: { commanderSocket: own } });
      const b = await login(s.app);
      const p = await createProject(s.app, b, "alpha");
      expect((await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/workspace`, headers: b.headers(), payload: { location: { kind: "local", path: repo } } })).statusCode).toBe(200);
      expect((await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "lab", label: "Lab", kind: "local", socket: lab, projectId: p.id }] } })).statusCode).toBe(200);

      // A Commander-started session is connected on start, through --mcp-config (a 0600 file).
      const rec = (await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/sessions`, headers: b.headers(), payload: { title: "Main" } })).json() as { id: string; name: string };
      const args = await waitPane(own, rec.name, /ARGS\[/);
      const cfgPath = /--mcp-config (\S+)/.exec(args)?.[1];
      // Lifecycle hooks: a 0600 --settings file reporting to Commander with the same token.
      const hooksPath = /--settings (\S+)\]/.exec(args)?.[1];
      expect(hooksPath).toBeTruthy();
      expect((await stat(hooksPath!)).mode & 0o077).toBe(0);
      const hooksCfg = JSON.parse(await readFile(hooksPath!, "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ type: string; url: string }> }>> };
      expect(Object.keys(hooksCfg.hooks)).toEqual(expect.arrayContaining(["SessionStart", "Stop", "Notification", "SubagentStart", "SubagentStop"]));
      expect(hooksCfg.hooks.Stop![0]!.hooks[0]).toMatchObject({ type: "http", url: expect.stringMatching(/\/agent-channel\/hooks$/) });
      expect(cfgPath).toBeTruthy();
      expect((await stat(cfgPath!)).mode & 0o077).toBe(0);
      const cfg = JSON.parse(await readFile(cfgPath!, "utf8")) as { mcpServers: { commander: { type: string; url: string; headers: { Authorization: string } } } };
      expect(cfg.mcpServers.commander.type).toBe("http");
      const mainToken = cfg.mcpServers.commander.headers.Authorization.replace(/^Bearer /, "");

      // The owner connects orch; the token is returned once, with the claude mcp add command.
      const bad = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/channel`, headers: b.headers(), payload: { source: "nope", session: "orch", name: "orch" } });
      expect(bad.statusCode).toBe(400);
      const conn = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/channel`, headers: b.headers(), payload: { source: "lab", session: "orch", name: "orch" } });
      expect(conn.statusCode).toBe(201);
      const { token: orchToken, member, commands } = conn.json() as { token: string; member: { id: string }; commands: Array<{ command: string }> };
      expect(commands[0]!.command).toMatch(/^(cd '[^']+' && )?claude mcp add --scope local --transport http commander http:\/\/127\.0\.0\.1:\d+\/agent-channel\/mcp --header "Authorization: Bearer acht_/);
      const list = (await s.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/channel`, headers: b.headers() })).json() as { members: Array<{ name: string; tokenHash?: string }> };
      expect(list.members.map((m) => m.name).sort()).toEqual(["main", "orch"]);
      expect(list.members.every((m) => m.tokenHash === undefined)).toBe(true);

      await s.app.listen({ port: 0, host: "127.0.0.1" });
      const url = `http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}/agent-channel/mcp`;

      // No token, or a wrong one: refused.
      expect((await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
      expect((await fetch(url, { method: "POST", headers: { authorization: `Bearer acht_${"x".repeat(43)}` }, body: "{}" })).status).toBe(401);

      const orch = await mcp(url, orchToken);
      const tools = (await orch.listTools()).tools.map((t) => t.name).sort();
      expect(tools).toEqual(["cancel_message", "check_inbox", "forget_memory", "get_message_status", "list_agents", "post_note", "read_channel", "read_memory", "read_project_document", "reply_to_message", "save_memory", "send_to_agent", "update_action"]);
      // Memory lives in Commander: the instructions say so, and the tools write the project's Agent notes.
      expect(orch.getInstructions()).toContain("this project's memory lives in Commander");
      expect(orch.getInstructions()!.length).toBeLessThan(2000);
      expect(JSON.parse(text(await orch.callTool({ name: "save_memory", arguments: { fact: "Deploys use deploy/account/update.sh [not] ## deploy/update.sh" } }))).data).toEqual({ saved: true });
      expect(JSON.parse(text(await orch.callTool({ name: "save_memory", arguments: { fact: "Deploys use deploy/account/update.sh [not] ## deploy/update.sh" } }))).data).toEqual({ saved: false });
      await orch.callTool({ name: "save_memory", arguments: { fact: "Staging is on port 8080" } });
      const mem = JSON.parse(text(await orch.callTool({ name: "read_memory", arguments: {} }))).data.memory as string;
      expect(mem).toContain("saved by agents");
      expect(mem).toMatch(/orch: Deploys use deploy\/account\/update\.sh \(not\) # deploy\/update\.sh/);
      expect(mem).toContain("Staging is on port 8080");
      expect(JSON.parse(text(await orch.callTool({ name: "forget_memory", arguments: { fact: "Staging is on port 8080" } }))).data).toEqual({ removed: 1 });
      expect(JSON.parse(text(await orch.callTool({ name: "read_memory", arguments: {} }))).data.memory).not.toContain("Staging");
      const notes = (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/steering/agent-notes`, headers: b.headers() })).body;
      expect(notes).toContain("orch: Deploys use");
      const seen = JSON.parse(text(await orch.callTool({ name: "list_agents", arguments: {} }))).data as { you: string; canMessage: Array<{ name: string }>; otherAgents: Array<{ name: string; kind: string; howToReach: string }> };
      expect(seen).toMatchObject({ you: "orch", canMessage: [{ name: "main" }] });
      // Commander's team is listed with how it is reached; connected sessions are not listed twice.
      expect(seen.otherAgents.filter((a) => a.kind === "team").map((a) => a.name)).toEqual(expect.arrayContaining(["advisor", "orchestrator"]));
      expect(seen.otherAgents.find((a) => a.name === "advisor")?.howToReach).toMatch(/owner chooses/);
      expect(seen.otherAgents.filter((a) => a.kind === "session")).toEqual([expect.objectContaining({ name: "lab/tl", state: "running, not connected" })]);

      // orch -> main: stored first; a key is required so a retry is never a second message.
      const noKey = await orch.callTool({ name: "send_to_agent", arguments: { to: "main", message: "please run the tests" } });
      expect(noKey.isError).toBe(true);
      const sent = await orch.callTool({ name: "send_to_agent", arguments: { to: "main", message: "please run the tests", idempotencyKey: "orch-tests-0001" } });
      expect(sent.isError).toBeFalsy();
      const sentData = JSON.parse(text(sent)).data as { messageId: string; status: string; duplicate: boolean };
      expect(sentData).toMatchObject({ duplicate: false });
      const again = JSON.parse(text(await orch.callTool({ name: "send_to_agent", arguments: { to: "main", message: "please run the tests", idempotencyKey: "orch-tests-0001" } }))).data as { messageId: string; duplicate: boolean };
      expect(again).toEqual({ messageId: sentData.messageId, status: expect.any(String), duplicate: true });
      // The stand-in is not Claude Code's input box: nothing is ever typed into it.
      await s.ctx.comms!.dispatcher.pump();
      expect(pane(own, rec.name)).not.toMatch(/please run the tests|Commander inbox/);
      const queued = JSON.parse(text(await orch.callTool({ name: "get_message_status", arguments: { messageId: sentData.messageId } }))).data as Array<{ status: string; waitReason?: string }>;
      expect(queued[0]!.status).toBe("stored");
      expect(queued[0]!.waitReason).toMatch(/^not delivered: /);

      // A busy main learns about it at the end of its turn through its Stop hook: nothing is typed.
      const hooksUrl = url.replace(/\/mcp$/, "/hooks");
      const hook = (body: unknown, token = mainToken) => fetch(hooksUrl, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await hook({ hook_event_name: "Stop" }, `acht_${"y".repeat(43)}`)).status).toBe(401);
      // The hook token (what the session's environment and token file hold) works for the hooks only: never as the
      // channel token, so a command that reads it cannot read the inbox, send or reply as main.
      const mainHook = hookToken(mainToken);
      expect(mainHook).toMatch(/^achk_[A-Za-z0-9_-]{43}$/);
      expect((await hook({ hook_event_name: "Notification", notification_type: "idle_prompt", message: "x" }, mainHook)).status).toBe(200);
      expect((await hook({ hook_event_name: "Stop" }, `achk_${"y".repeat(43)}`)).status).toBe(401);
      expect((await fetch(url, { method: "POST", headers: { authorization: `Bearer ${mainHook}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status).toBe(401);
      const stop = (await (await hook({ hook_event_name: "Stop", stop_hook_active: false, session_id: "11111111-2222-4333-8444-555555555555" })).json()) as { decision: string; reason: string };
      expect(stop).toEqual({ decision: "block", reason: expect.stringMatching(/^Commander inbox: 1 new message from .*check_inbox/) });
      // Never a loop: when Claude Code is already continuing because of a Stop hook, nothing is added.
      expect(await (await hook({ hook_event_name: "Stop", stop_hook_active: true })).text()).toBe("");
      await hook({ hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" });
      const mainAgent = s.ctx.comms!.agents.byName(p.id, "main")!;
      expect(s.ctx.comms!.lifecycle.get(mainAgent.agentId)).toMatchObject({ sessionId: "11111111-2222-4333-8444-555555555555", waitingFor: expect.stringMatching(/^permission/), source: "hook" });

      // main reads its inbox (the receiver acknowledgment) and answers; orch gets the correlated reply.
      const main = await mcp(url, mainToken);
      const inbox = JSON.parse(text(await main.callTool({ name: "check_inbox", arguments: {} }))).data as { new: Array<{ id: string; from: string; authority: string; text: string }> };
      expect(inbox.new).toEqual([expect.objectContaining({ id: sentData.messageId, from: "orch", authority: "peer-request", text: "please run the tests" })]);
      expect(JSON.parse(text(await main.callTool({ name: "check_inbox", arguments: {} }))).data.new).toEqual([]);
      const rep = JSON.parse(text(await main.callTool({ name: "reply_to_message", arguments: { messageId: sentData.messageId, text: "tests pass" } }))).data as { replyId: string };
      const status = JSON.parse(text(await orch.callTool({ name: "get_message_status", arguments: { messageId: sentData.messageId } }))).data as Array<{ status: string; replies: string[] }>;
      expect(status[0]).toMatchObject({ status: "replied", replies: [rep.replyId] });
      const back = JSON.parse(text(await orch.callTool({ name: "check_inbox", arguments: {} }))).data as { new: Array<{ replyTo: string; text: string }> };
      expect(back.new).toEqual([expect.objectContaining({ replyTo: sentData.messageId, text: "tests pass" })]);
      expect(pane(lab, "orch")).not.toMatch(/orch-got/);
      // Unknown agent: a clear error, nothing stored, nothing typed anywhere.
      const unknown = await main.callTool({ name: "send_to_agent", arguments: { to: "ghost", message: "x", idempotencyKey: "ghost-000001" } });
      expect(unknown.isError).toBe(true);

      await main.callTool({ name: "post_note", arguments: { text: "release notes drafted" } });
      const log = JSON.parse(text(await orch.callTool({ name: "read_channel", arguments: { limit: 10 } }))).data as Array<{ from: string; to: string[]; text: string }>;
      expect(log.map((m) => [m.from, m.to, m.text])).toEqual([
        ["orch", ["main"], "please run the tests"],
        ["main", ["orch"], "tests pass"],
        ["main", [], "release notes drafted"],
      ]);
      // The owner sees the same log as a session of the project.
      const sessions = (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/sessions`, headers: b.headers() })).json() as { data: Array<{ title: string; messageCount: number }> };
      expect(sessions.data.find((x) => x.title === "Agent channel")?.messageCount).toBe(3);

      // Disconnecting orch revokes its token; ending main revokes main's.
      await orch.close();
      expect((await s.app.inject({ method: "DELETE", url: `/api/direct/channel/${member.id}`, headers: b.headers() })).statusCode).toBe(204);
      await expect(mcp(url, orchToken)).rejects.toThrow();
      await main.close();
      expect((await s.app.inject({ method: "DELETE", url: `/api/direct/sessions/${rec.id}`, headers: b.headers() })).statusCode).toBe(204);
      await expect(mcp(url, mainToken)).rejects.toThrow();
    } finally {
      delete process.env.AICOMMANDER_DIRECT_HOOKS;
      await rm(base, { recursive: true, force: true });
    }
  }, 40_000);
});
