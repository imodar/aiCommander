/*
 * Real-runtime canary for the first communication slice:
 *
 *   authenticated owner request -> durable message -> one existing, real Claude Code session
 *   -> receiver acknowledgment (its own check_inbox call) -> correlated reply visible in Commander
 *
 * plus the two refusal cases on the same real session: a permission prompt, and a shell after Claude
 * Code exited, receive no paste and no Enter.
 *
 * It runs the official Claude Code CLI (whatever `claude` is on PATH, signed in however this machine
 * is signed in) in its own tmux server and an isolated config folder, and a Commander built from this
 * checkout on a random local port. It makes a few small model calls (model alias from CANARY_MODEL,
 * default "haiku"). Evidence is written as JSON to CANARY_OUT (default docs/evidence/canary-roundtrip.json).
 *
 *   npx tsx scripts/canary-roundtrip.ts
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { classifyPane } from "../apps/server/src/comms/pane";
import { createProject, login, startServer } from "../apps/server/test/helpers";

const SOCK = `canary-${process.pid}`;
const SESSION = "orch-canary";
const MODEL = process.env.CANARY_MODEL ?? "haiku";
const OUT = process.env.CANARY_OUT ?? path.join(process.cwd(), "docs", "evidence", "canary-roundtrip.json");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmux = (...args: string[]) => execFileSync("tmux", ["-L", SOCK, ...args]).toString();
const screen = () => tmux("capture-pane", "-p", "-J", "-t", `=${SESSION}:`, "-S", "-60").split("\n");
const command = () => tmux("display-message", "-p", "-t", `=${SESSION}:`, "#{pane_current_command}").trim();
const verdict = () => classifyPane({ command: command(), lines: screen() });
const log: Array<{ at: string; step: string; detail?: unknown }> = [];
const step = (s: string, detail?: unknown) => {
  log.push({ at: new Date().toISOString(), step: s, ...(detail === undefined ? {} : { detail }) });
  console.log(`[canary] ${s}`, detail === undefined ? "" : JSON.stringify(detail).slice(0, 400));
};

async function until<T>(what: string, fn: () => Promise<T | null> | T | null, ms: number): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(1000);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function main(): Promise<void> {
  const base = await mkdtemp(path.join(os.tmpdir(), "aic-canary-"));
  const work = path.join(base, "repos", "canary");
  const cfg = path.join(base, "claude-config");
  await mkdir(work, { recursive: true });
  await mkdir(cfg, { recursive: true });
  execFileSync("git", ["init", "-q", work]);
  // An isolated config folder: onboarding done and this folder trusted, nothing else (no credentials copied).
  await writeFile(path.join(cfg, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, theme: "dark", projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }));
  const s = await startServer({ config: { workspaceRoots: [path.join(base, "repos")] } });
  const result: Record<string, unknown> = { kind: "real Claude Code CLI in tmux (not a stand-in)", claudeVersion: execFileSync("claude", ["--version"]).toString().trim(), model: MODEL };
  try {
    const b = await login(s.app);
    const p = await createProject(s.app, b, "canary");
    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/workspace`, headers: b.headers(), payload: { location: { kind: "local", path: work } } });
    await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "canary", label: "Canary", kind: "local", socket: SOCK, projectId: p.id }] } });
    await s.app.listen({ port: 0, host: "127.0.0.1" });
    const url = `http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}/agent-channel/mcp`;

    // The existing session's channel membership (as the owner's Connect does), then the session itself.
    tmux("new-session", "-d", "-s", "placeholder", "-x", "160", "-y", "45", "sleep 3600");
    const conn = (await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/channel`, headers: b.headers(), payload: { source: "canary", session: SESSION, name: "orch" } })).json() as { token: string };
    const mcpFile = path.join(base, "mcp.json");
    await writeFile(mcpFile, JSON.stringify({ mcpServers: { commander: { type: "http", url, headers: { Authorization: `Bearer ${conn.token}` } } } }), { mode: 0o600 });
    // Approved launch profile for the canary: model, and permission to use the inbox tools without a prompt.
    const allowed = ["check_inbox", "reply_to_message", "update_action", "get_message_status", "read_memory", "list_agents", "read_channel", "read_project_document"].map((t) => `mcp__commander__${t}`).join(",");
    const launch = `CLAUDE_CONFIG_DIR='${cfg}' exec claude --model ${MODEL} --mcp-config '${mcpFile}' --allowedTools '${allowed}'`;
    tmux("new-session", "-d", "-s", SESSION, "-x", "160", "-y", "45", "-c", work, launch);
    step("started real Claude Code session", { session: SESSION, launchProfile: { model: MODEL, allowedTools: allowed.split(",") } });
    await until("Claude Code input box", () => (verdict().cls === "claude-idle" ? true : null), 60_000);
    step("receiver terminal verified idle", verdict());

    // 1. Round trip.
    const send = await s.app.inject({ method: "POST", url: `/api/comms/projects/${p.id}/messages`, headers: b.headers(), payload: { to: "orch", text: "Canary check from the owner: reply with exactly the word PONG followed by the current working directory.", idempotencyKey: "canary-roundtrip-0001" } });
    const sent = send.json() as { message: { id: string; status: string } };
    if (send.statusCode >= 300) throw new Error(`owner send refused: ${send.body}`);
    step("owner message persisted", { http: send.statusCode, id: sent.message.id, status: sent.message.status });
    const dup = (await s.app.inject({ method: "POST", url: `/api/comms/projects/${p.id}/messages`, headers: b.headers(), payload: { to: "orch", text: "Canary check from the owner: reply with exactly the word PONG followed by the current working directory.", idempotencyKey: "canary-roundtrip-0001" } })).json() as { duplicate: boolean; message: { id: string } };
    step("same idempotency key again", { duplicate: dup.duplicate, sameId: dup.message.id === sent.message.id });
    await s.ctx.comms!.dispatcher.pump();
    const final = await until(
      "a correlated reply",
      async () => {
        await s.ctx.comms!.dispatcher.pump();
        const r = (await s.app.inject({ method: "GET", url: `/api/comms/messages/${sent.message.id}`, headers: b.headers() })).json() as { message: { status: string; receivedAt?: string; lastWake?: unknown }; replies: Array<{ id: string; text: string; replyTo: string; from: { name: string } }> };
        return r.message.status === "replied" && r.replies.length ? r : null;
      },
      180_000,
    );
    step("correlated reply visible to the owner", { status: final.message.status, receivedAt: final.message.receivedAt, lastWake: final.message.lastWake, replies: final.replies });
    result.roundTrip = { messageId: sent.message.id, duplicateReturnedSameId: dup.duplicate && dup.message.id === sent.message.id, final };
    await until("the turn to finish", () => (verdict().cls === "claude-idle" ? true : null), 120_000);

    // 2. Permission prompt: nothing is typed.
    tmux("send-keys", "-t", `=${SESSION}:`, "-l", "Use the Bash tool to run exactly: touch canary-perm.txt");
    await sleep(300);
    tmux("send-keys", "-t", `=${SESSION}:`, "Enter");
    await until("a permission prompt", () => (verdict().cls === "claude-permission" ? true : null), 90_000);
    const before = screen().join("\n");
    const m2 = (await s.app.inject({ method: "POST", url: `/api/comms/projects/${p.id}/messages`, headers: b.headers(), payload: { to: "orch", text: "This must wait until the prompt is answered.", idempotencyKey: "canary-perm-0001" } })).json() as { message: { id: string } };
    for (let i = 0; i < 3; i++) {
      await s.ctx.comms!.dispatcher.pump();
      await sleep(1000);
    }
    const st2 = s.ctx.comms!.dispatcher.view(s.ctx.comms!.dispatcher.get(m2.message.id)!);
    const after = screen().join("\n");
    result.permissionPrompt = { verdict: verdict(), status: st2.status, waitReason: st2.waitReason, wakes: st2.wakes, noWakeOnScreen: (after.match(/Commander inbox/g) ?? []).length === (before.match(/Commander inbox/g) ?? []).length, screenStillPermission: classifyPane({ command: command(), lines: after.split("\n") }).cls === "claude-permission" };
    step("permission prompt: no paste, no Enter", result.permissionPrompt);
    tmux("send-keys", "-t", `=${SESSION}:`, "Escape");
    await until("idle after the prompt", () => (verdict().cls === "claude-idle" ? true : null), 60_000);

    // 3. Shell after Claude Code exits (the old run line kept a shell open): nothing is typed.
    tmux("respawn-pane", "-k", "-t", `=${SESSION}:`, "-c", work, "sh");
    await sleep(800);
    const m3 = (await s.app.inject({ method: "POST", url: `/api/comms/projects/${p.id}/messages`, headers: b.headers(), payload: { to: "orch", text: "This must not be typed into a shell.", idempotencyKey: "canary-shell-0001" } })).json() as { message: { id: string } };
    await s.ctx.comms!.dispatcher.pump();
    const st3 = s.ctx.comms!.dispatcher.view(s.ctx.comms!.dispatcher.get(m3.message.id)!);
    result.shell = { command: command(), verdict: verdict(), status: st3.status, waitReason: st3.waitReason, wakes: st3.wakes, screenHasText: /must not be typed|Commander inbox/.test(screen().join("\n")) };
    step("shell: no paste, no Enter", result.shell);
    result.steps = log;
    result.ok =
      (result.roundTrip as { duplicateReturnedSameId: boolean }).duplicateReturnedSameId &&
      st2.wakes === 0 && (result.permissionPrompt as { noWakeOnScreen: boolean }).noWakeOnScreen &&
      st3.wakes === 0 && !(result.shell as { screenHasText: boolean }).screenHasText;
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
    result.steps = log;
    try {
      result.lastScreen = screen().slice(-25);
    } catch {
      /* gone */
    }
  } finally {
    await mkdir(path.dirname(OUT), { recursive: true });
    await writeFile(OUT, `${JSON.stringify(result, null, 2)}\n`);
    try {
      tmux("kill-server");
    } catch {
      /* gone */
    }
    await s.close();
    await rm(base, { recursive: true, force: true });
  }
  console.log(`[canary] ${result.ok ? "PASS" : "FAIL"} -> ${OUT}`);
  if (!result.ok) process.exitCode = 1;
}

void main();
