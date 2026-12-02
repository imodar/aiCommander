/*
 * Real-runtime canary for the account switch, with the official Claude Code CLI:
 *
 *   1. orch runs in tmux under the default config folder and learns a code word (owner message, real turn)
 *   2. a switch to ".claude-b" is REFUSED when the target's sign-in comes from the environment rather
 *      than from that folder's own login (what this machine has), and orch keeps running untouched
 *   3. with that check explicitly relaxed for this canary only (AICOMMANDER_SWITCH_AUTH_METHODS, so the
 *      mechanics can run here), the switch runs: preflight, safe point, stop, verified transfer, launch
 *      with the same flags, verification of conversation id + config folder + channel, commit
 *   4. after the switch, orch is asked for the code word through the dispatcher: the answer proves the
 *      conversation itself was restored in the new config folder
 *
 * What it does NOT prove: a change of Claude *account*. This machine has one sign-in, inherited from its
 * environment, used by both folders. That part needs two accounts on the real host.
 *
 *   npx tsx scripts/canary-switch.ts      (evidence: docs/evidence/canary-switch.json)
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { classifyPane } from "../apps/server/src/comms/pane";
import { createProject, login, startServer } from "../apps/server/test/helpers";

const MODEL = process.env.CANARY_MODEL ?? "haiku";
const OUT = process.env.CANARY_OUT ?? path.join(process.cwd(), "docs", "evidence", "canary-switch.json");
const SOCK = `canary-sw-${process.pid}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmux = (...a: string[]) => execFileSync("tmux", ["-L", SOCK, ...a]).toString();
const verdict = () => classifyPane({ command: tmux("display-message", "-p", "-t", "=orch:", "#{pane_current_command}").trim(), lines: tmux("capture-pane", "-p", "-J", "-t", "=orch:", "-S", "-60").split("\n") });
const steps: Array<{ at: string; step: string; detail?: unknown }> = [];
const step = (s: string, d?: unknown) => {
  steps.push({ at: new Date().toISOString(), step: s, ...(d === undefined ? {} : { detail: d }) });
  console.log(`[canary-switch] ${s}`, d === undefined ? "" : JSON.stringify(d).slice(0, 500));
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
  const base = await mkdtemp(path.join(os.tmpdir(), "aic-cansw-"));
  const home = path.join(base, "home");
  const work = path.join(base, "repos", "app");
  await mkdir(work, { recursive: true });
  execFileSync("git", ["init", "-q", work]);
  const trust = (extra = {}) => JSON.stringify({ hasCompletedOnboarding: true, theme: "dark", projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } }, ...extra });
  await mkdir(path.join(home, ".claude"), { recursive: true });
  await mkdir(path.join(home, ".claude-b"), { recursive: true });
  await writeFile(path.join(home, ".claude.json"), trust());
  await writeFile(path.join(home, ".claude-b", ".claude.json"), trust());
  const port = await new Promise<number>((res) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const p0 = (srv.address() as AddressInfo).port;
      srv.close(() => res(p0));
    });
  });
  const s = await startServer({ config: { workspaceRoots: [path.join(base, "repos")], host: "127.0.0.1", port } });
  const result: Record<string, unknown> = { kind: "real Claude Code CLI in tmux; one inherited sign-in on this machine (no real account change)", claudeVersion: execFileSync("claude", ["--version"]).toString().trim(), model: MODEL };
  const env = { ...process.env, HOME: home };
  try {
    const b = await login(s.app);
    const p = await createProject(s.app, b, "canary");
    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/workspace`, headers: b.headers(), payload: { location: { kind: "local", path: work } } });
    await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "lab", label: "Lab", kind: "local", socket: SOCK, projectId: p.id }] } });
    await s.app.listen({ port, host: "127.0.0.1" });
    const url = `http://127.0.0.1:${port}/agent-channel/mcp`;

    // orch's channel, added the way the owner's Connect does it (local scope, in its folder, default account).
    tmux("new-session", "-d", "-s", "placeholder", "sleep 3600");
    // The tmux server's environment is the one sessions inherit: HOME is the canary's.
    tmux("set-environment", "-g", "HOME", home);
    const conn = (await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/channel`, headers: b.headers(), payload: { source: "lab", session: "orch", name: "orch" } })).json() as { token: string };
    execFileSync("sh", ["-c", `cd '${work}' && env -u CLAUDE_CONFIG_DIR claude mcp add --scope local --transport http commander ${url} --header 'Authorization: Bearer ${conn.token}' >/dev/null`], { env });
    const allowed = ["check_inbox", "reply_to_message", "update_action", "get_message_status", "list_agents", "read_channel", "read_project_document"].map((t) => `mcp__commander__${t}`).join(",");
    // Memory tools off for this canary: the code word must come back from the conversation itself.
    const denied = ["read_memory", "save_memory", "forget_memory"].map((t) => `mcp__commander__${t}`).join(",");
    tmux("new-session", "-d", "-s", "orch", "-x", "160", "-y", "45", "-c", work, `PATH="$HOME/.local/bin:$PATH"; exec env -u ANTHROPIC_API_KEY -u CLAUDE_CONFIG_DIR claude --model ${MODEL} --allowedTools ${allowed} --disallowedTools ${denied}`);
    await until("orch idle", () => (verdict().cls === "claude-idle" ? true : null), 60_000);
    step("orch started (default config folder, real CLI)", { flags: ["--model", MODEL, "--allowedTools", allowed, "--disallowedTools", denied] });

    const ask = async (text: string, key: string) => {
      const r = (await s.app.inject({ method: "POST", url: `/api/comms/projects/${p.id}/messages`, headers: b.headers(), payload: { to: "orch", text, idempotencyKey: key } })).json() as { message: { id: string } };
      return until(
        `reply to ${key}`,
        async () => {
          await s.ctx.comms!.dispatcher.pump();
          const m = (await s.app.inject({ method: "GET", url: `/api/comms/messages/${r.message.id}`, headers: b.headers() })).json() as { message: { status: string; receivedGeneration?: number }; replies: Array<{ text: string }> };
          return m.message.status === "replied" && m.replies.length ? m : null;
        },
        180_000,
      );
    };
    const first = await ask("Remember this code word for later: ORCHID-42. Reply with just: noted.", "canary-sw-remember-1");
    step("orch learned the code word (real turn)", { reply: first.replies[0]!.text });
    await until("orch idle", () => (verdict().cls === "claude-idle" ? true : null), 120_000);

    // Commander reads orch's conversation id from its process.
    await until(
      "Commander to know orch's conversation",
      async () => {
        await s.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/live`, headers: b.headers() });
        try {
          return tmux("show-options", "-v", "-t", "=orch:", "@achan-sid").trim().match(/^[0-9a-f-]{36} \.claude$/) ? true : null;
        } catch {
          return null; // not read yet
        }
      },
      30_000,
    );
    const sid = tmux("show-options", "-v", "-t", "=orch:", "@achan-sid").trim().split(" ")[0]!;
    const pidBefore = tmux("display-message", "-p", "-t", "=orch:", "#{pane_pid}").trim();
    const switchTo = async () => {
      const r = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/native/switch`, headers: b.headers(), payload: { source: "lab", session: "orch", account: ".claude-b" } });
      const id = (r.json() as { operation: { id: string } }).operation.id;
      return until(
        "the switch to finish",
        async () => {
          const op = ((await s.app.inject({ method: "GET", url: `/api/direct/switch/${id}`, headers: b.headers() })).json() as { operation: { step: string } & Record<string, unknown> }).operation;
          return ["committed", "failed", "refused", "rolled_back"].includes(op.step) ? op : null;
        },
        180_000,
      );
    };

    // 2. Real refusal: the target's sign-in is not that folder's own login here.
    const refused = await switchTo();
    result.refusedSwitch = { step: refused.step, auth: refused.auth, failure: refused.failure, orchUntouched: tmux("display-message", "-p", "-t", "=orch:", "#{pane_pid}").trim() === pidBefore };
    step("switch refused: inherited sign-in is not the target folder's own login", result.refusedSwitch);

    // 3. Canary-only override, then the real switch mechanics.
    process.env.AICOMMANDER_SWITCH_AUTH_METHODS = "oauth_token";
    const op = await switchTo();
    result.switch = op;
    step("switch finished", { step: op.step, history: (op.history as Array<{ step: string; outcome: string; detail: string }>).map((h) => `${h.step}:${h.outcome} ${h.detail}`.slice(0, 160)) });
    if (op.step !== "committed") throw new Error("switch did not commit");
    const cmdline = execFileSync("sh", ["-c", `tr '\\000' ' ' < /proc/$(tmux -L ${SOCK} display-message -p -t =orch: '#{pane_pid}')/cmdline`]).toString();
    const copied = path.join(home, ".claude-b", "projects", work.replace(/[^A-Za-z0-9]/g, "-"), `${sid}.jsonl`);
    result.afterSwitch = { cmdline: cmdline.replace(/mcp__commander__[a-z_]+,?/g, "").trim(), transcriptInTarget: (await readFile(copied, "utf8").catch(() => "")).length > 0, sameConversation: cmdline.includes(`--resume ${sid}`) };
    step("new process", result.afterSwitch);
    await until("orch idle on .claude-b", () => (verdict().cls === "claude-idle" ? true : null), 60_000);

    // 4. The restored conversation answers from its own history.
    const second = await ask("What was the code word I asked you to remember? Reply with just the code word.", "canary-sw-recall-1");
    result.recall = { reply: second.replies[0]!.text, receivedGeneration: second.message.receivedGeneration, containsCodeWord: /ORCHID-42/.test(second.replies[0]!.text) };
    step("conversation restored: recall after the switch", result.recall);
    result.ok = refused.step === "refused" && (result.refusedSwitch as { orchUntouched: boolean }).orchUntouched && (result.recall as { containsCodeWord: boolean }).containsCodeWord && (result.afterSwitch as { sameConversation: boolean }).sameConversation;
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
    try {
      result.lastScreen = tmux("capture-pane", "-p", "-t", "=orch:").split("\n").filter((l) => l.trim()).slice(-20);
    } catch {
      /* gone */
    }
  } finally {
    result.steps = steps;
    delete process.env.AICOMMANDER_SWITCH_AUTH_METHODS;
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
  console.log(`[canary-switch] ${result.ok ? "PASS" : "FAIL"} -> ${OUT}`);
  if (!result.ok) process.exitCode = 1;
}

void main();
