/**
 * Live end-to-end check against the real providers:
 *   owner -> OpenAI advisor (Responses API) -> Claude orchestrator (Agent SDK) -> advisor -> owner
 *
 * Usage (keys come from the environment / secret store, never from arguments):
 *   CODEX_ADVISOR_WORKDIR=/path/to/read-only/dir [CODEX_PATH=/usr/local/bin/codex] ANTHROPIC_API_KEY=... \
 *   CLAUDE_ORCHESTRATOR_WORKDIR=/path/to/read-only/checkout \
 *   npx tsx packages/relay/scripts/smoke.ts [data-root]
 *
 * Exit codes: 0 answered with at least one real Claude hop, 1 failed,
 * 2 not configured (nothing was sent). It never reports success it did not observe.
 */
import { mkdir, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import { type Advisor, ClaudeCliOrchestrator, ClaudeOrchestrator, CodexAdvisor, type Orchestrator, OpenAIAdvisor, Relay } from "../src/index";

const root = process.argv[2] ? path.resolve(process.argv[2]) : await mkdtemp(path.join(os.tmpdir(), "aic-smoke-"));
await mkdir(root, { recursive: true, mode: 0o700 });
const env = { ...process.env, CLAUDE_ORCHESTRATOR_CONFIG_DIR: process.env.CLAUDE_ORCHESTRATOR_CONFIG_DIR ?? path.join(root, "runtimes", "claude-code") };
// COMMANDER_ADVISOR=codex (default: the owner's signed-in Codex CLI, no API key) or openai (Responses API key).
const advisor: Advisor = (env.COMMANDER_ADVISOR ?? "codex") === "openai" ? OpenAIAdvisor.fromEnv(env) : CodexAdvisor.fromEnv(env);
// COMMANDER_ORCHESTRATOR=cli (default: the owner's signed-in Claude Code CLI, no API key) or sdk (Agent SDK + API key).
const orchestrator: Orchestrator = (env.COMMANDER_ORCHESTRATOR ?? "cli") === "sdk" ? ClaudeOrchestrator.fromEnv(env) : ClaudeCliOrchestrator.fromEnv(env);
const st = { advisor: advisor.status(), orchestrator: orchestrator.status() };
console.log(JSON.stringify({ dataRoot: root, ...st }, null, 2));
console.log("NOTE: the orchestrator here is a LOCAL Claude Code session that this test starts itself. It is NOT the existing plusINTRANET orchestrator.");
if (advisor instanceof CodexAdvisor) console.log(`codex login: ${JSON.stringify(await advisor.probeLogin())}`);
if (st.advisor.state !== "ready" || st.orchestrator.state !== "ready") {
  console.log("NOT CONFIGURED: nothing was sent.");
  process.exit(2);
}

const store = await CommanderStore.open(root, process.env.AIC_ALLOW_UNTRUSTED_FS ? { filesystemPolicy: "allow-untrusted-for-tests" } : {});
const owner = { kind: "owner", id: "owner-smoke", displayName: "Owner" } as const;
try {
  const project = (await store.listProjects()).find((p) => p.slug === "smoke") ?? (await store.createProject({ name: "Smoke test", slug: "smoke" }, owner));
  const session = await store.openSession(project.id, { title: "Advisor to Claude smoke test", participants: [owner] }, owner);
  const relay = new Relay(store, advisor, orchestrator);
  const out = await relay.submit(project.id, session.id, owner,
    "Ask the Claude orchestrator to list the top-level directories of its working directory, then tell me what it found and whether it succeeded.");
  for (const m of await store.listMessages(project.id, session.id)) {
    console.log(`\n[${m.sender.id} ${m.kind} ${m.deliveryState} ${m.correlationId}]\n${m.content.type === "text" ? m.content.text : "(attachment)"}`);
  }
  const s = await store.getSession(project.id, session.id);
  console.log(`\nruntime bindings: ${JSON.stringify(s?.runtimeBindings)}`);
  if (orchestrator instanceof ClaudeCliOrchestrator) console.log(`claude credential source reported by the CLI: ${orchestrator.lastCredentialSource ?? "(no run)"}`);
  const realHop = out.status === "answered" && out.orchestratorCalls > 0 && (await store.listMessages(project.id, session.id)).some((m) => m.kind === "instruction" && m.deliveryState === "delivered");
  console.log(`\nRESULT: ${realHop ? "ANSWERED with a delivered Claude hop" : `${out.status.toUpperCase()}${"reason" in out ? `: ${out.reason}` : " (advisor did not consult Claude)"}`}`);
  process.exitCode = realHop ? 0 : 1;
} finally {
  await store.close();
}
