import { createHash } from "node:crypto";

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

export function readAgentFile(path: string, markdown: string): AgentFile {
  const fm = parseFrontmatter(markdown);
  const str = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(", ") : (v ?? ""));
  const fileName = path.split("/").pop()!.replace(/\.md$/, "");
  const toolsRaw = fm.tools;
  const tools = (Array.isArray(toolsRaw) ? toolsRaw : str(toolsRaw).split(",")).map((t) => clean(t, 120)).filter(Boolean).slice(0, 64);
  // Without a description in the frontmatter, the first prose line of the body says what it does.
  const body = markdown.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/, "");
  const firstLine = body.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find((l) => l.length > 0) ?? "";
  return {
    name: clean(str(fm.name), 120) || fileName,
    description: clean(str(fm.description) || firstLine, 1000),
    model: clean(str(fm.model), 120) || null,
    tools,
  };
}

/** Stable registry key for a project agent: unique per project and file path, valid as a role id. */
export function projectAgentKey(projectId: string, path: string, name: string): string {
  const h = createHash("sha256").update(`${projectId}\u0000${path}`).digest("hex").slice(0, 8);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "agent";
  return `pa-${h}-${slug}`.replace(/-+$/, "");
}
