import { createHash } from "node:crypto";
import type { ProjectAgent, ProjectAgentsView } from "@aicommander/contracts";
import type { RoleAssignment, RuntimeLookup, SubagentDefinition } from "@aicommander/relay";
import type { BrainService } from "../brain/importer";

/**
 * Reads agent definitions from a project's imported `.claude/agents/*.md` files.
 * The frontmatter is a small YAML subset (`key: value`, quoted values, `|`/`>` blocks,
 * `- item` lists). Anything else is ignored rather than guessed. Read-only.
 */

export interface AgentFile {
  name: string;
  description: string;
  model: string | null;
  tools: string[];
  /** `skills:` the agent loads (names of .claude/skills folders). */
  skills: string[];
  /** `effort:` as written (low, medium, high...). */
  effort: string | null;
  /** The file's body after the frontmatter: the agent's own instructions. */
  prompt: string;
}

const unquote = (v: string) => {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
};
const clean = (s: string, max: number) => s.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

export function parseFrontmatter(markdown: string): Record<string, string | string[]> {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(markdown);
  if (!m) return {};
  const out: Record<string, string | string[]> = {};
  const lines = m[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const raw = kv[2]!;
    const block: string[] = [];
    while (i + 1 < lines.length && /^(\s+\S|\s*$)/.test(lines[i + 1]!) && !/^[A-Za-z_][\w-]*\s*:/.test(lines[i + 1]!)) block.push(lines[++i]!);
    if (/^[|>][-+]?\s*$/.test(raw)) out[key] = block.map((l) => l.trim()).join(raw.startsWith("|") ? "\n" : " ").trim();
    else if (raw.trim() === "" && block.some((l) => /^\s*-\s+/.test(l))) out[key] = block.filter((l) => /^\s*-\s+/.test(l)).map((l) => unquote(l.replace(/^\s*-\s+/, "")));
    else if (/^\[.*\]$/.test(raw.trim())) out[key] = raw.trim().slice(1, -1).split(",").map(unquote).filter(Boolean);
    else out[key] = [unquote(raw), ...block.map((l) => l.trim())].filter(Boolean).join(" ");
  }
  return out;
}

/** Splits a tools line on commas outside parentheses: "Agent(a, b), Read" is two tools. */
export function splitTools(line: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of line) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

export function readAgentFile(path: string, markdown: string): AgentFile {
  const fm = parseFrontmatter(markdown);
  const str = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(", ") : (v ?? ""));
  const fileName = path.split("/").pop()!.replace(/\.md$/, "");
  const toolsRaw = fm.tools;
  const tools = (Array.isArray(toolsRaw) ? toolsRaw : splitTools(str(toolsRaw))).map((t) => clean(t, 120)).filter(Boolean).slice(0, 64);
  const skillsRaw = fm.skills;
  const skills = (Array.isArray(skillsRaw) ? skillsRaw : str(skillsRaw).split(",")).map((t) => clean(t, 120)).filter(Boolean).slice(0, 64);
  // Without a description in the frontmatter, the first prose line of the body says what it does.
  const body = markdown.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/, "");
  const firstLine = body.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find((l) => l.length > 0) ?? "";
  return {
    name: clean(str(fm.name), 120) || fileName,
    description: clean(str(fm.description) || firstLine, 1000),
    model: clean(str(fm.model), 120) || null,
    tools,
    skills,
    effort: clean(str(fm.effort), 40) || null,
    prompt: body.trim().slice(0, 20_000),
  };
}

/** Stable registry key for a project agent: unique per project and file path, valid as a role id. */
export function projectAgentKey(projectId: string, path: string, name: string): string {
  const h = createHash("sha256").update(`${projectId}\u0000${path}`).digest("hex").slice(0, 8);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "agent";
  return `pa-${h}-${slug}`.replace(/-+$/, "");
}

/** Subagent key the orchestrator sees: the agent's name as a CLI-safe slug. */
export const subagentName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "agent";

/** Agents the orchestrator can delegate to: Claude Code only runs Claude subagents. */
export const RUNS_AS_SUBAGENT = "claude-code";

/** Reads the project's agents from its last import, with each one's model choice. */
export async function listProjectAgents(brain: BrainService, lookup: RuntimeLookup | undefined, projectId: string): Promise<{ view: ProjectAgentsView; files: Map<string, AgentFile> }> {
  const index = await brain.getIndex(projectId as never);
  const agents: ProjectAgent[] = [];
  const files = new Map<string, AgentFile>();
  for (const meta of (index?.documents ?? []).filter((d) => d.kind === "agent")) {
    const doc = await brain.getDocument(projectId as never, meta.id);
    if (!doc) continue;
    const f = readAgentFile(meta.path, doc.markdown);
    const roleKey = projectAgentKey(projectId, meta.path, f.name);
    files.set(roleKey, f);
    let chosen: RoleAssignment | null = null;
    try {
      chosen = (await lookup?.assignmentFor(roleKey)) ?? null;
    } catch {
      /* registry unreadable: show what the file says */
    }
    const runs = !chosen || chosen.providerId === RUNS_AS_SUBAGENT;
    agents.push({
      roleKey,
      docId: meta.id,
      path: meta.path,
      name: f.name,
      description: f.description,
      declaredModel: f.model,
      tools: f.tools,
      ...(f.skills.length ? { skills: f.skills } : {}),
      ...(f.effort ? { effort: f.effort } : {}),
      runtime: chosen ? { providerId: chosen.providerId, model: chosen.model, source: "assignment" } : f.model ? { providerId: "", model: f.model, source: "file" } : { providerId: "", model: null, source: "none" },
      subagent: subagentName(f.name),
      runnable: runs,
      ...(runs ? {} : { notRunnableReason: "Commander runs project agents inside the Claude Code orchestrator, so only Claude Code models apply for now." }),
    });
  }
  return { view: { importedAt: index?.importedAt ?? null, commit: index?.source.commit ?? null, agents }, files };
}

/** The project agents as orchestrator subagents, each with its chosen model. */
export async function projectSubagents(brain: BrainService, lookup: RuntimeLookup | undefined, projectId: string): Promise<Record<string, SubagentDefinition>> {
  const { view, files } = await listProjectAgents(brain, lookup, projectId);
  const out: Record<string, SubagentDefinition> = {};
  for (const a of view.agents) {
    if (!a.runnable || out[a.subagent]) continue;
    const f = files.get(a.roleKey)!;
    const model = a.runtime.source === "assignment" ? (a.runtime.model ?? undefined) : f.model && f.model !== "inherit" ? f.model : undefined;
    out[a.subagent] = { description: a.description || a.name, prompt: f.prompt || a.description || a.name, ...(f.tools.length ? { tools: f.tools } : {}), ...(model ? { model } : {}) };
  }
  return out;
}
