import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { type AgentDefinition, AgentDefinition as AgentDefinitionSchema, nowTimestamp } from "@aicommander/contracts";
import { z } from "zod";
import { HttpError } from "../http/errors";

/**
 * The owner's team definitions, stored as one small JSON file in the data
 * root (`system/agents.json`, 0600, written atomically). Advisor and
 * orchestrator always exist; the owner adds workers. Which provider and model
 * fills each agent is the runtime registry's job, keyed by the agent id.
 */

const FileSchema = z.strictObject({ version: z.literal(1), agents: z.array(AgentDefinitionSchema).max(64) });

const BUILT_IN: { id: "advisor" | "orchestrator"; name: string; description: string; instructions: string }[] = [
  { id: "advisor", name: "Advisor", description: "Talks with you, challenges plans and decides when to consult the orchestrator. Read-only.", instructions: "" },
  { id: "orchestrator", name: "Orchestrator", description: "Works in each project's own work location and answers the advisor's requests with evidence. Read-only unless you put a project in work mode.", instructions: "" },
];

const OLD_DESCRIPTIONS = new Set(["Reads the project and answers the advisor's requests with evidence. Read-only in this build."]);

export class AgentRegistry {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  static forDataRoot(dataRoot: string): AgentRegistry {
    return new AgentRegistry(path.join(dataRoot, "system", "agents.json"));
  }

  async list(): Promise<AgentDefinition[]> {
    const stored = await this.read();
    const at = nowTimestamp();
    const builtIn = BUILT_IN.map((b) => {
      const kept = stored.find((a) => a.id === b.id);
      if (!kept) return { ...b, roleClass: b.id, builtIn: true, createdAt: at, updatedAt: at };
      // A description the owner never changed follows the product (it used to say "Read-only in this build").
      return OLD_DESCRIPTIONS.has(kept.description) ? { ...kept, description: b.description } : kept;
    });
    return [...builtIn, ...stored.filter((a) => !a.builtIn)];
  }

  async get(id: string): Promise<AgentDefinition | null> {
    return (await this.list()).find((a) => a.id === id) ?? null;
  }

  create(input: { id: string; name: string; description: string; instructions?: string | undefined }): Promise<AgentDefinition> {
    return this.write(async (agents) => {
      if (BUILT_IN.some((b) => b.id === input.id) || agents.some((a) => a.id === input.id)) throw new HttpError(409, "conflict", `agent "${input.id}" already exists`);
      const at = nowTimestamp();
      const a: AgentDefinition = { id: input.id, name: input.name, description: input.description, instructions: input.instructions ?? "", roleClass: "worker", builtIn: false, createdAt: at, updatedAt: at };
      agents.push(a);
      return a;
    });
  }

  update(id: string, patch: { name?: string | undefined; description?: string | undefined; instructions?: string | undefined }): Promise<AgentDefinition> {
    return this.write(async (agents) => {
      let a = agents.find((x) => x.id === id);
      if (!a) {
        const b = BUILT_IN.find((x) => x.id === id);
        if (!b) throw new HttpError(404, "not_found", "agent not found");
        const at = nowTimestamp();
        a = { ...b, roleClass: b.id, builtIn: true, createdAt: at, updatedAt: at };
        agents.push(a);
      }
      if (patch.name !== undefined) a.name = patch.name;
      if (patch.description !== undefined) a.description = patch.description;
      if (patch.instructions !== undefined && !a.builtIn) a.instructions = patch.instructions;
      a.updatedAt = nowTimestamp();
      return a;
    });
  }

  remove(id: string): Promise<void> {
    return this.write(async (agents) => {
      if (BUILT_IN.some((b) => b.id === id)) throw new HttpError(409, "conflict", "built-in agents cannot be removed");
      const i = agents.findIndex((a) => a.id === id);
      if (i < 0) throw new HttpError(404, "not_found", "agent not found");
      agents.splice(i, 1);
    });
  }

  private async read(): Promise<AgentDefinition[]> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    return FileSchema.parse(JSON.parse(raw)).agents;
  }

  /** Serialized read-modify-write with an atomic, fsynced replace. */
  private write<T>(fn: (agents: AgentDefinition[]) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const agents = await this.read();
      const out = await fn(agents);
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
      const fh = await open(tmp, "wx", 0o600);
      try {
        await fh.writeFile(JSON.stringify(FileSchema.parse({ version: 1, agents }), null, 2));
        await fh.sync();
      } finally {
        await fh.close();
      }
      await rename(tmp, this.file);
      return out;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}
