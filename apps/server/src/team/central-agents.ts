import { randomBytes } from "node:crypto";
import {
  type CentralAgentDoc,
  type CentralAgentId,
  type CentralAgentMeta,
  CentralAgentPath,
  CentralAgentsIndex,
  type CopyToCentralRequest,
  type CopyToCentralResult,
  nowTimestamp,
  type ProjectId,
  type SaveCentralAgentRequest,
} from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import type { SubagentDefinition } from "@aicommander/relay";
import { readAgentFile, subagentName } from "../agents/project-agents";
import type { BrainService } from "../brain/importer";
import { HttpError } from "../http/errors";

/**
 * The central agents library: agent files kept in Commander itself
 * (`system/central-agents/`), shared by every project the owner attaches them
 * to. Same format Claude Code reads (frontmatter + instructions), arranged in
 * folders. They are steering, not code, so they never go into a project's repo.
 *
 * Files are stored by id (`<id>.md`) with an index that holds each one's
 * folder path, so a path can never point outside the library.
 */

const DIR = ["system", "central-agents"];
const INDEX = [...DIR, "index.json"];
const DOC = (id: string) => [...DIR, `${id}.md`];
const MAX_AGENTS = 500;
const MAX_BYTES = 64 * 1024;
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

export class CentralAgents {
  constructor(
    private readonly store: CommanderStore,
    private readonly onChange: () => void = () => undefined,
  ) {}

  async list(): Promise<CentralAgentMeta[]> {
    const all = (await this.store.files.readJson(INDEX, CentralAgentsIndex))?.agents ?? [];
    return [...all].sort((a, b) => a.path.localeCompare(b.path));
  }

  async get(id: CentralAgentId): Promise<CentralAgentDoc | null> {
    const meta = (await this.list()).find((a) => a.id === id);
    if (!meta) return null;
    return { meta, markdown: (await this.store.files.readText(DOC(id))) ?? "" };
  }

  private mutate<T>(fn: (agents: CentralAgentMeta[]) => Promise<T>): Promise<T> {
    return this.store.files.mutex.run("central-agents", async () => {
      const agents = (await this.store.files.readJson(INDEX, CentralAgentsIndex))?.agents ?? [];
      const out = await fn(agents);
      await this.store.files.writeJson(INDEX, CentralAgentsIndex, { version: 1, agents });
      this.onChange();
      return out;
    });
  }

  private metaFor(id: CentralAgentId, path: string, markdown: string, extra: Partial<CentralAgentMeta> = {}): CentralAgentMeta {
    const f = readAgentFile(path, markdown);
    return { id, path, name: f.name, description: f.description, model: f.model, tools: f.tools, bytes: bytes(markdown), updatedAt: nowTimestamp(), ...extra };
  }

  async create(req: SaveCentralAgentRequest): Promise<CentralAgentDoc> {
    if (bytes(req.markdown) > MAX_BYTES) throw new HttpError(413, "invalid_input", "agent file is too large");
    return this.mutate(async (agents) => {
      if (agents.length >= MAX_AGENTS) throw new HttpError(409, "conflict", `the library holds at most ${MAX_AGENTS} agents`);
      if (agents.some((a) => a.path === req.path)) throw new HttpError(409, "conflict", "an agent with this path already exists");
      const id = `ca_${randomBytes(6).toString("hex")}` as CentralAgentId;
      const meta = this.metaFor(id, req.path, req.markdown);
      await this.store.files.writeText(DOC(id), req.markdown);
      agents.push(meta);
      return { meta, markdown: req.markdown };
    });
  }

  async update(id: CentralAgentId, req: SaveCentralAgentRequest): Promise<CentralAgentDoc> {
    if (bytes(req.markdown) > MAX_BYTES) throw new HttpError(413, "invalid_input", "agent file is too large");
    return this.mutate(async (agents) => {
      const i = agents.findIndex((a) => a.id === id);
      if (i < 0) throw new HttpError(404, "not_found", "agent not found");
      if (agents.some((a) => a.id !== id && a.path === req.path)) throw new HttpError(409, "conflict", "an agent with this path already exists");
      const prev = agents[i]!;
      const meta = this.metaFor(id, req.path, req.markdown, prev.copiedFrom ? { copiedFrom: prev.copiedFrom } : {});
      await this.store.files.writeText(DOC(id), req.markdown);
      agents[i] = meta;
      return { meta, markdown: req.markdown };
    });
  }

  async remove(id: CentralAgentId): Promise<void> {
    await this.mutate(async (agents) => {
      const i = agents.findIndex((a) => a.id === id);
      if (i < 0) throw new HttpError(404, "not_found", "agent not found");
      agents.splice(i, 1);
      await this.store.files.removeFile(DOC(id));
    });
  }

  /**
   * Copies a project's imported agents into the library, keeping their folder tree
   * under `folder`. An agent already copied from the same file is replaced.
   */
  async copyFromProject(brain: BrainService, projectId: ProjectId, req: CopyToCentralRequest): Promise<CopyToCentralResult> {
    const index = await brain.getIndex(projectId);
    if (!index) throw new HttpError(409, "conflict", "the project's files have not been imported yet");
    const wanted = req.docIds ? new Set(req.docIds) : null;
    const docs = index.documents.filter((d) => d.kind === "agent" && (!wanted || wanted.has(d.id)));
    const files: { path: string; source: string; markdown: string }[] = [];
    const skipped: CopyToCentralResult["skipped"] = [];
    for (const d of docs) {
      const doc = await brain.getDocument(projectId, d.id);
      if (!doc) {
        skipped.push({ path: d.path, reason: "snapshot missing" });
        continue;
      }
      const target = libraryPath(req.folder, d.path);
      if (!target) {
        skipped.push({ path: d.path, reason: "path cannot be kept in the library" });
        continue;
      }
      if (bytes(doc.markdown) > MAX_BYTES) {
        skipped.push({ path: d.path, reason: "too large" });
        continue;
      }
      files.push({ path: target, source: d.path, markdown: doc.markdown });
    }
    return this.mutate(async (agents) => {
      let copied = 0;
      let replaced = 0;
      for (const f of files) {
        // Only the same file copied before is replaced; another agent already at that path is never overwritten.
        const same = agents.findIndex((a) => a.copiedFrom?.projectId === projectId && a.copiedFrom.path === f.source);
        const clash = agents.findIndex((a, i) => i !== same && a.path === f.path);
        if (clash >= 0) {
          skipped.push({ path: f.source, reason: `the library already has a different agent at ${f.path}` });
          continue;
        }
        if (same < 0 && agents.length >= MAX_AGENTS) {
          skipped.push({ path: f.source, reason: "the library is full" });
          continue;
        }
        const id = same >= 0 ? agents[same]!.id : (`ca_${randomBytes(6).toString("hex")}` as CentralAgentId);
        const meta = this.metaFor(id, f.path, f.markdown, { copiedFrom: { projectId, path: f.source.slice(0, 1024) } });
        await this.store.files.writeText(DOC(id), f.markdown);
        if (same >= 0) {
          agents[same] = meta;
          replaced++;
        } else {
          agents.push(meta);
          copied++;
        }
      }
      return { copied, replaced, skipped };
    });
  }

  /** The library as orchestrator subagents. A repeated name keeps the first file (by path) and is reported in the UI. */
  async subagents(): Promise<Record<string, SubagentDefinition>> {
    const out: Record<string, SubagentDefinition> = {};
    for (const meta of await this.list()) {
      const key = subagentName(meta.name);
      if (out[key]) continue;
      const markdown = (await this.store.files.readText(DOC(meta.id))) ?? "";
      const f = readAgentFile(meta.path, markdown);
      out[key] = {
        description: f.description || f.name,
        prompt: f.prompt || f.description || f.name,
        ...(f.tools.length ? { tools: f.tools } : {}),
        ...(f.model && f.model !== "inherit" ? { model: f.model } : {}),
      };
    }
    return out;
  }
}

/**
 * Library path for a project agent file: the part after `.claude/agents/`, with the project
 * folders in front of `.claude` kept as a prefix when the repo has several (`app/.claude/agents/x.md`
 * becomes `app/x.md`), all under `folder`. null when it cannot be expressed safely.
 */
export function libraryPath(folder: string, sourcePath: string): string | null {
  const parts = sourcePath.split("/").filter(Boolean);
  const ci = parts.indexOf(".claude");
  if (ci < 0 || parts[ci + 1] !== "agents") return null;
  const segs = [...(folder ? folder.split("/") : []), ...parts.slice(0, ci), ...parts.slice(ci + 2)].map((s) => s.replace(/[^A-Za-z0-9._ -]/g, "-").replace(/^[^A-Za-z0-9_]+/, "_").slice(0, 64));
  const p = segs.join("/");
  const ok = CentralAgentPath.safeParse(p);
  return ok.success ? ok.data : null;
}
