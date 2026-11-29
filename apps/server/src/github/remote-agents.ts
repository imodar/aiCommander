import type { ProjectId } from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { z } from "zod";
import type { IssueThread } from "./client";
import type { ResolvedGitHub } from "./bindings";

/*
 * Agents on other computers (another Claude account, say on the work PC) that talk to the project
 * through GitHub issues under their own GitHub account. Commander cannot reach those computers;
 * it shows what the account says in the project's repository: the issues it takes part in, and
 * the latest one's conversation. Read-only: replies go on GitHub.
 */

const Agent = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/),
  login: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/),
});
export const RemoteAgentsFile = z.strictObject({ version: z.literal(1), agents: z.array(Agent).max(20) });
export type RemoteAgent = z.infer<typeof Agent>;
const FILE = (p: ProjectId) => ["projects", p, "settings", "remote-agents.json"];

export interface RemoteAgentView extends RemoteAgent {
  issues: Array<{ number: number; title: string; state: "open" | "closed"; url: string; updatedAt: string | null }>;
  /** The conversation of the issue it was active in last (its last comments). */
  thread: IssueThread | null;
  /** When the account last wrote there, and what. */
  lastAt: string | null;
  error: string | null;
}

export class RemoteAgents {
  constructor(private readonly store: CommanderStore) {}

  async list(projectId: ProjectId): Promise<RemoteAgent[]> {
    return (await this.store.files.readJson(FILE(projectId), RemoteAgentsFile))?.agents ?? [];
  }

  async set(projectId: ProjectId, agents: RemoteAgent[]): Promise<RemoteAgent[]> {
    const seen = new Set<string>();
    const clean = agents.filter((a) => !seen.has(a.name.toLowerCase()) && seen.add(a.name.toLowerCase()));
    await this.store.files.mutex.run(`remote-agents:${projectId}`, () => this.store.files.writeJson(FILE(projectId), RemoteAgentsFile, { version: 1, agents: clean }));
    return clean;
  }

  async view(projectId: ProjectId, gh: ResolvedGitHub | null): Promise<RemoteAgentView[]> {
    const agents = await this.list(projectId);
    return Promise.all(
      agents.map(async (a): Promise<RemoteAgentView> => {
        if (!gh) return { ...a, issues: [], thread: null, lastAt: null, error: "this project has no GitHub repository" };
        if (!gh.client) return { ...a, issues: [], thread: null, lastAt: null, error: gh.problem ?? "GitHub is not connected: add a token on the Accounts page" };
        try {
          const issues = await gh.client.issuesInvolving(gh.repo, a.login);
          const top = issues.find((i) => i.state === "open") ?? issues[0];
          const thread = top ? await gh.client.issueThread(gh.repo, top.number) : null;
          const mine = thread?.comments.filter((c) => c.author.toLowerCase() === a.login.toLowerCase()) ?? [];
          return { ...a, issues, thread, lastAt: mine[mine.length - 1]?.at ?? null, error: null };
        } catch (e) {
          return { ...a, issues: [], thread: null, lastAt: null, error: e instanceof Error ? e.message : String(e) };
        }
      }),
    );
  }
}
