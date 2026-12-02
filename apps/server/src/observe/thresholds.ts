import type { FileStore } from "@aicommander/filestore";
import { z } from "zod";
import type { Thresholds } from "./incidents";

/*
 * The watchdog's thresholds per project, and per agent within a project, set by the owner. The defaults come
 * from the environment (thresholdsFromEnv); a project value replaces the default for that project, an agent
 * value replaces it for messages to that agent. Stored in settings/observe-thresholds.json.
 *
 * The owner edits them in owner units (minutes, seconds, counts); the rules read milliseconds.
 */

const FILE = ["settings", "observe-thresholds.json"];

export const ProjectThresholdInput = z.strictObject({
  queueMinutes: z.number().min(1).max(1440).optional(),
  maxWakes: z.number().int().min(1).max(20).optional(),
  urgentAckSeconds: z.number().int().min(10).max(3600).optional(),
  progressMinutes: z.number().min(1).max(1440).optional(),
  promptMinutes: z.number().min(1).max(1440).optional(),
  downMinutes: z.number().min(1).max(1440).optional(),
  heartbeatMinutes: z.number().min(1).max(1440).optional(),
  glmIdleMinutes: z.number().min(1).max(1440).optional(),
  resultMinutes: z.number().min(1).max(1440).optional(),
});
export type ProjectThresholdInput = z.infer<typeof ProjectThresholdInput>;

/** What may differ per agent: how long its messages may wait, how often it is woken, how fast it must answer. */
export const AgentThresholdInput = ProjectThresholdInput.pick({ queueMinutes: true, maxWakes: true, urgentAckSeconds: true, progressMinutes: true });
export type AgentThresholdInput = z.infer<typeof AgentThresholdInput>;

const Entry = z.strictObject({
  projectId: z.string().max(80),
  values: ProjectThresholdInput,
  agents: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/), AgentThresholdInput),
  setAt: z.string(),
  setBy: z.string().max(120),
});
type Entry = z.infer<typeof Entry>;
const File = z.strictObject({ schemaVersion: z.literal(1), projects: z.array(Entry).max(500) });

const MIN = 60_000;

/** Owner units → the rules' milliseconds, over a base. */
export function applyThresholds(base: Thresholds, v: ProjectThresholdInput | AgentThresholdInput | undefined): Thresholds {
  if (!v) return base;
  const p = v as ProjectThresholdInput;
  return {
    ...base,
    ...(p.queueMinutes !== undefined ? { queueMs: p.queueMinutes * MIN } : {}),
    ...(p.maxWakes !== undefined ? { maxWakes: p.maxWakes } : {}),
    ...(p.urgentAckSeconds !== undefined ? { urgentAckMs: p.urgentAckSeconds * 1000 } : {}),
    ...(p.progressMinutes !== undefined ? { progressMs: p.progressMinutes * MIN } : {}),
    ...(p.promptMinutes !== undefined ? { promptMs: p.promptMinutes * MIN } : {}),
    ...(p.downMinutes !== undefined ? { downMs: p.downMinutes * MIN } : {}),
    ...(p.heartbeatMinutes !== undefined ? { heartbeatMs: p.heartbeatMinutes * MIN } : {}),
    ...(p.glmIdleMinutes !== undefined ? { glmIdleMs: p.glmIdleMinutes * MIN } : {}),
    ...(p.resultMinutes !== undefined ? { resultMs: p.resultMinutes * MIN } : {}),
  };
}

/** The rules' milliseconds → owner units (what the screen shows as the effective values). */
export function thresholdsInOwnerUnits(t: Thresholds): Required<ProjectThresholdInput> {
  return {
    queueMinutes: t.queueMs / MIN,
    maxWakes: t.maxWakes,
    urgentAckSeconds: t.urgentAckMs / 1000,
    progressMinutes: t.progressMs / MIN,
    promptMinutes: t.promptMs / MIN,
    downMinutes: t.downMs / MIN,
    heartbeatMinutes: t.heartbeatMs / MIN,
    glmIdleMinutes: t.glmIdleMs / MIN,
    resultMinutes: t.resultMs / MIN,
  };
}

export class ThresholdStore {
  private entries: Entry[] = [];
  private constructor(
    private readonly files: FileStore,
    private readonly base: Thresholds,
  ) {}

  static async load(files: FileStore, base: Thresholds): Promise<ThresholdStore> {
    const s = new ThresholdStore(files, base);
    s.entries = (await files.readJson(FILE, File).catch(() => null))?.projects ?? [];
    return s;
  }

  defaults(): Thresholds {
    return this.base;
  }

  get(projectId: string): { values: ProjectThresholdInput; agents: Record<string, AgentThresholdInput>; setAt?: string; setBy?: string } {
    const e = this.entries.find((x) => x.projectId === projectId);
    return e ? { values: e.values, agents: e.agents, setAt: e.setAt, setBy: e.setBy } : { values: {}, agents: {} };
  }

  /** The thresholds a project's rules use. */
  forProject(projectId: string): Thresholds {
    return applyThresholds(this.base, this.entries.find((x) => x.projectId === projectId)?.values);
  }

  /** The thresholds for messages to one agent of a project (the project's, then the agent's own). */
  forAgent(projectId: string, name: string): Thresholds {
    const e = this.entries.find((x) => x.projectId === projectId);
    return applyThresholds(applyThresholds(this.base, e?.values), e?.agents[name]);
  }

  async set(projectId: string, values: ProjectThresholdInput, agents: Record<string, AgentThresholdInput>, by: string): Promise<void> {
    await this.files.mutex.run("settings:observe-thresholds", async () => {
      const entry: Entry = { projectId, values, agents, setAt: new Date().toISOString(), setBy: by.slice(0, 120) };
      this.entries = [...this.entries.filter((x) => x.projectId !== projectId), entry];
      await this.files.writeJson(FILE, File, { schemaVersion: 1, projects: this.entries });
    });
  }
}
