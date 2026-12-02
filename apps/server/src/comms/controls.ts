import { nowTimestamp } from "@aicommander/contracts";
import type { FileStore } from "@aicommander/filestore";
import { z } from "zod";
import type { ProjectControl } from "./dispatcher";

/*
 * The project's own control state, set by the owner only:
 *   hold   - automated messages are stored but not delivered (owner messages still go)
 *   freeze - requests for action from advisors and agents are refused; plain messages go
 *   stop   - only the owner can message the project's agents; recovery actions stop
 * Applied by the shared dispatcher and the recovery loop, so every entry point (Agent Channel,
 * external MCP, Commander actions) is bound by the same rule.
 */

const FILE = ["settings", "project-controls.json"];
const Entry = z.strictObject({ projectId: z.string().max(80), state: z.enum(["none", "hold", "freeze", "stop"]), reason: z.string().max(300), setAt: z.string(), setBy: z.string().max(120) });
const ControlsFile = z.strictObject({ schemaVersion: z.literal(1), projects: z.array(Entry).max(500) });
export type ControlEntry = z.infer<typeof Entry>;

export class ProjectControls {
  private entries: ControlEntry[] = [];
  private constructor(private readonly files: FileStore) {}

  static async load(files: FileStore): Promise<ProjectControls> {
    const c = new ProjectControls(files);
    c.entries = (await files.readJson(FILE, ControlsFile).catch(() => null))?.projects ?? [];
    return c;
  }

  state(projectId: string): ProjectControl {
    return this.entries.find((e) => e.projectId === projectId)?.state ?? "none";
  }

  get(projectId: string): ControlEntry | null {
    return this.entries.find((e) => e.projectId === projectId) ?? null;
  }

  async set(projectId: string, state: ProjectControl, reason: string, by: string): Promise<ControlEntry> {
    const entry: ControlEntry = { projectId, state, reason: reason.slice(0, 300), setAt: nowTimestamp(), setBy: by.slice(0, 120) };
    await this.files.mutex.run("settings:project-controls", async () => {
      const next = [...this.entries.filter((e) => e.projectId !== projectId), entry];
      await this.files.writeJson(FILE, ControlsFile, { schemaVersion: 1, projects: next });
      this.entries = next;
    });
    return entry;
  }
}
