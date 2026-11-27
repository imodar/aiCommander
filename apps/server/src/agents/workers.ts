import type { AgentDefinition } from "@aicommander/contracts";
import type { RoleAssignment, RuntimeLookup, SubagentDefinition } from "@aicommander/relay";
import type { AgentRegistry } from "./registry";

/**
 * The owner's own team members (Agent Studio workers) run as delegates of the
 * orchestrator, in whichever project it is working on: the orchestrator hands
 * a worker a task, the worker answers inside that run, and the delegation is
 * recorded on the orchestrator's reply. A worker has the orchestrator's tools
 * and nothing more.
 */

const RUNS_AS_SUBAGENT = "claude-code";

/** The name the orchestrator delegates to; also the `agent` reference recorded on its reply. */
export const workerSubagentName = (id: string) => `worker-${id}`;

export function workerRunnable(chosen: RoleAssignment | null): { runnable: true } | { runnable: false; reason: string } {
  if (!chosen || chosen.providerId === RUNS_AS_SUBAGENT) return { runnable: true };
  return { runnable: false, reason: "Workers run inside the Claude Code orchestrator, so only Claude Code models apply. Pick a Claude Code model, or clear the choice." };
}

async function chosenFor(lookup: RuntimeLookup | undefined, id: string): Promise<RoleAssignment | null> {
  try {
    return (await lookup?.assignmentFor(id)) ?? null;
  } catch {
    return null;
  }
}

export async function workerState(lookup: RuntimeLookup | undefined, a: AgentDefinition): Promise<{ runnable: true } | { runnable: false; reason: string }> {
  return workerRunnable(await chosenFor(lookup, a.id));
}

/** Every runnable worker as an orchestrator subagent, on its chosen model. */
export async function workerSubagents(registry: AgentRegistry, lookup: RuntimeLookup | undefined): Promise<Record<string, SubagentDefinition>> {
  const out: Record<string, SubagentDefinition> = {};
  for (const a of await registry.list()) {
    if (a.roleClass !== "worker") continue;
    const chosen = await chosenFor(lookup, a.id);
    if (!workerRunnable(chosen).runnable) continue;
    const what = a.description.trim() || a.name;
    out[workerSubagentName(a.id)] = {
      description: `${a.name}: ${what}`.slice(0, 600),
      prompt: [`You are "${a.name}", a member of the owner's team in the AI Command Center, working on a task the orchestrator delegated to you.`, a.instructions.trim() || what, "Answer with evidence (file paths, line numbers) and say plainly what you could not verify."].join("\n\n"),
      ...(chosen?.model ? { model: chosen.model } : {}),
    };
  }
  return out;
}
