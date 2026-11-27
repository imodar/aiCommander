import type { ProjectId, Task } from "@aicommander/contracts";
import type { WorkspaceService } from "../workspace/service";
import type { TaskService, TeamService } from "./service";

/*
 * Chat commands the owner types in a project conversation. Commander answers them itself, from
 * what it already knows: no model is called and nothing is changed. Anything else that starts
 * with "/" goes to the advisor as usual.
 *
 *   /help    the commands
 *   /status  the project's work location, members and what runs now
 *   /tasks   open tasks and the last ones that ended
 *   /doctor  checks the work location (folder, git, Claude Code) and each member's account
 */

export const COMMANDS = ["help", "status", "tasks", "doctor"] as const;
type Command = (typeof COMMANDS)[number];

export interface CommandDeps {
  team: TeamService;
  tasks: TaskService;
  workspace: WorkspaceService;
  paused: () => boolean;
}

/** The command a chat text asks for, or null when it is not one of Commander's own. */
export function commandOf(text: string): Command | null {
  const m = /^\/([a-z]+)\s*$/i.exec(text.trim());
  const c = m?.[1]?.toLowerCase();
  return c && (COMMANDS as readonly string[]).includes(c) ? (c as Command) : null;
}

const line = (t: Task) => `- ${t.state}: "${t.title}" (${t.assignee})${t.parentId ? ", a piece" : ""}${t.work ? `, branch ${t.work.branch} ${t.work.state}` : ""}`;

export class ChatCommands {
  constructor(private readonly d: CommandDeps) {}

  private async where(projectId: ProjectId): Promise<"none" | "local" | "ssh" | "default"> {
    const w = await this.d.workspace.get(projectId);
    if (!w || w.location.kind === "none") return this.d.workspace.hasDefault ? "default" : "none";
    return w.location.kind;
  }

  async run(projectId: ProjectId, command: Command): Promise<string> {
    switch (command) {
      case "help":
        return [
          "Commander commands (answered by Commander itself, no model is called):",
          "/status  work location, members and what runs now",
          "/tasks   open tasks and the last ones that ended",
          "/doctor  checks the work location and each member's account",
          "/help    this list",
          "Anything else goes to the advisor.",
        ].join("\n");
      case "status":
        return this.status(projectId);
      case "tasks":
        return this.taskList(projectId);
      case "doctor":
        return this.doctor(projectId);
    }
  }

  private async status(projectId: ProjectId): Promise<string> {
    const [w, open] = await Promise.all([this.d.workspace.view(projectId), this.d.tasks.openByMember(projectId)]);
    const team = await this.d.team.view(projectId, await this.where(projectId), open);
    const { maxRunning, running } = this.d.tasks.limits;
    return [
      `Work location: ${w.effective.summary} (${w.effective.access === "write" ? "may edit, each task on its own branch" : "read-only"}).`,
      `Agents: ${team.agents.effective}.`,
      team.members.length ? "Members:" : "No member accounts yet (Team & tasks).",
      ...team.members.map((m) => `- ${m.name}${m.role ? ` (${m.role})` : ""}: ${m.account?.label ?? "no account"}, ${m.usable ? "usable" : (m.reason ?? "not usable")}, runs ${m.parallel} at once, ${m.open} open task(s)`),
      `This server runs ${running} of at most ${maxRunning} task sessions now.`,
      this.d.paused() ? "The emergency stop is ON: no AI writes and no new runs." : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  private async taskList(projectId: ProjectId): Promise<string> {
    const { tasks } = await this.d.tasks.view(projectId);
    const open = tasks.filter((t) => t.state === "queued" || t.state === "running" || t.state === "waiting");
    const ended = tasks.filter((t) => !open.includes(t)).slice(0, 5);
    if (!tasks.length) return "No tasks yet.";
    return [open.length ? `Open (${open.length}):` : "No open tasks.", ...open.slice(0, 30).map(line), ended.length ? "Last ended:" : "", ...ended.map(line)].filter(Boolean).join("\n");
  }

  private async doctor(projectId: ProjectId): Promise<string> {
    const [test, open] = await Promise.all([this.d.workspace.test(projectId), this.d.tasks.openByMember(projectId)]);
    const team = await this.d.team.view(projectId, await this.where(projectId), open);
    const out = ["Work location:", ...test.steps.map((s) => `- ${s.ok ? "ok" : "PROBLEM"} ${s.name}: ${s.detail}`)];
    out.push(team.members.length ? "Members:" : "Members: none yet.");
    for (const m of team.members) out.push(`- ${m.usable && m.account?.state === "ok" ? "ok" : "PROBLEM"} ${m.name}: ${m.account ? `${m.account.label} (${m.account.state})` : "the account was removed"}${m.reason ? `, ${m.reason}` : ""}`);
    if (this.d.paused()) out.push("- PROBLEM emergency stop is on (Backup & Recovery)");
    return out.join("\n");
  }
}
