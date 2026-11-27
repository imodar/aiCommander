import type { ActorRef, Approval, Project, ProjectId } from "@aicommander/contracts";
import { z } from "zod";
import type { ApprovalService } from "../approvals/service";
import { HttpError } from "../http/errors";
import { gitSourceRepos, type ResolvedGitHub } from "./bindings";
import { type GitHubClient, parseRepo } from "./client";

/*
 * GitHub writes, only through Approvals (SECURITY.md). Three actions:
 *
 *   github.pr.merge    target github:<owner>/<repo>#<n>  args {method}            revision = PR head SHA
 *   github.pr.comment  target github:<owner>/<repo>#<n>  args {body}              revision optional (PR head)
 *   github.pr.create   target github:<owner>/<repo>      args {title, head, base, body?, draft?}  revision = head branch SHA
 *
 * The request is validated when it is created, so the owner approves a
 * well-formed action on the project's own repository. At execution the
 * executor reads the current head from GitHub and consumes the approval with
 * it: if the code moved since approval, the approval is invalidated and
 * nothing is written. The approval is used once (operation intent
 * `approval:<id>`); a network failure during the write is recorded as
 * "unknown" and never retried. GitHub's own rules (branch protection,
 * required reviews and checks) stay authoritative: GitHub refusing is a
 * "failed" outcome, never bypassed. Writes are off unless the server sets
 * AICOMMANDER_GITHUB_WRITES=1.
 */

export const GITHUB_ACTIONS = ["github.pr.merge", "github.pr.comment", "github.pr.create"] as const;
type GitHubAction = (typeof GITHUB_ACTIONS)[number];

const Branch = z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/).refine((b) => !b.includes(".."), "invalid branch");
const MergeArgs = z.strictObject({ method: z.enum(["merge", "squash", "rebase"]) });
const CommentArgs = z.strictObject({ body: z.string().trim().min(1).max(10_000) });
const CreateArgs = z.strictObject({ title: z.string().trim().min(1).max(256), head: Branch, base: Branch, body: z.string().max(20_000).optional(), draft: z.boolean().optional() });
const SHA = /^[0-9a-f]{40}$/;

export function isGitHubAction(action: string): action is GitHubAction {
  return (GITHUB_ACTIONS as readonly string[]).includes(action);
}

interface Parsed {
  action: GitHubAction;
  repo: string;
  number?: number;
  args: z.infer<typeof MergeArgs> | z.infer<typeof CommentArgs> | z.infer<typeof CreateArgs>;
}

/** The github.com repository of a project's first github git source (used when it has no binding). */
export function projectRepo(project: Project): string | null {
  return gitSourceRepos(project)[0] ?? null;
}

function bad(message: string): never {
  throw new HttpError(400, "invalid_input", message);
}

/**
 * Checks an approval request for a GitHub action. Throws 400 when it is not
 * well-formed for the project's repository in effect (`bound`: its GitHub
 * binding, else its github.com git source).
 */
export function validateGitHubRequest(bound: string | null, action: string, target: string, args: Record<string, unknown>, revision: string | undefined): Parsed {
  if (!isGitHubAction(action)) bad("unknown GitHub action");
  const m = /^github:([^#]+)(?:#([1-9][0-9]{0,9}))?$/.exec(target);
  if (!m) bad("target must be github:<owner>/<repo>#<number> (or github:<owner>/<repo> to open a pull request)");
  const repo = m[1]!;
  parseRepo(repo);
  if (!bound || bound.toLowerCase() !== repo.toLowerCase()) bad("the target repository is not this project's GitHub repository");
  const number = m[2] ? Number(m[2]) : undefined;
  if (action === "github.pr.create") {
    if (number !== undefined) bad("opening a pull request targets the repository, not a number");
    const a = CreateArgs.safeParse(args);
    if (!a.success) bad(`invalid arguments: ${a.error.issues[0]?.path.join(".")} ${a.error.issues[0]?.message}`);
    if (a.data.head === a.data.base) bad("head and base must differ");
    if (!revision || !SHA.test(revision)) bad("revision must be the head branch commit SHA");
    return { action, repo, args: a.data };
  }
  if (number === undefined) bad("target must name a pull request: github:<owner>/<repo>#<number>");
  if (action === "github.pr.merge") {
    const a = MergeArgs.safeParse(args);
    if (!a.success) bad("invalid arguments: method must be merge, squash or rebase");
    if (!revision || !SHA.test(revision)) bad("revision must be the pull request head SHA");
    return { action, repo, number, args: a.data };
  }
  const a = CommentArgs.safeParse(args);
  if (!a.success) bad("invalid arguments: body is required (at most 10000 characters)");
  if (revision !== undefined && !SHA.test(revision)) bad("revision, when given, must be the pull request head SHA");
  return { action, repo, number, args: a.data };
}

export interface ExecuteResult {
  approval: Approval;
  outcome: "succeeded" | "failed" | "unknown";
  detail: string;
  url?: string;
}

export class GitHubExecutor {
  constructor(
    private readonly approvals: ApprovalService,
    private readonly resolve: (project: Project) => Promise<ResolvedGitHub | null>,
    private readonly enabled: boolean,
  ) {}

  get writesEnabled(): boolean {
    return this.enabled;
  }

  async execute(projectId: ProjectId, project: Project, approvalId: Approval["id"], actor: ActorRef): Promise<ExecuteResult> {
    if (!this.enabled) throw new HttpError(409, "conflict", "GitHub writes are turned off on this server (set AICOMMANDER_GITHUB_WRITES=1 to allow approved writes)");
    const a = await this.approvals.get(projectId, approvalId);
    if (!isGitHubAction(a.action)) throw new HttpError(400, "invalid_input", "this approval is not a GitHub action");
    if (a.state !== "approved") throw new HttpError(409, "conflict", `approval is ${a.state}`);
    // The binding in effect NOW: a repository changed since the request was made fails validation here.
    const r = await this.resolve(project);
    const p = validateGitHubRequest(r?.repo ?? null, a.action, a.target, a.args, a.revision);
    const gh = r?.client;
    if (!gh) throw new HttpError(409, "conflict", r?.problem ?? "GitHub is not connected on this server");
    const { owner, repo } = parseRepo(p.repo);

    // The revision as it is NOW. A different value invalidates the approval inside consume().
    let current: string | undefined;
    if (p.action === "github.pr.create") {
      current = (await gh.branchHeadNow(p.repo, (p.args as z.infer<typeof CreateArgs>).head)) ?? "missing";
    } else if (a.revision !== undefined) {
      const pr = await gh.pullNow(p.repo, p.number!);
      if (!pr) throw new HttpError(404, "not_found", "pull request not found on GitHub");
      if (p.action === "github.pr.merge" && (pr.state !== "open" || pr.merged)) throw new HttpError(409, "conflict", `pull request is ${pr.merged ? "already merged" : pr.state}`);
      current = pr.headSha;
    }
    const { operationId } = await this.approvals.consume(projectId, approvalId, { action: a.action, target: a.target, argsHash: a.argsHash, ...(current !== undefined ? { revision: current } : {}) }, actor);

    // From here the approval is spent. Report exactly one outcome.
    let res: Awaited<ReturnType<GitHubClient["write"]>>;
    if (p.action === "github.pr.merge") {
      res = await gh.write("PUT", `/repos/${owner}/${repo}/pulls/${p.number}/merge`, { sha: a.revision, merge_method: (p.args as z.infer<typeof MergeArgs>).method });
    } else if (p.action === "github.pr.comment") {
      res = await gh.write("POST", `/repos/${owner}/${repo}/issues/${p.number}/comments`, { body: (p.args as z.infer<typeof CommentArgs>).body });
    } else {
      const c = p.args as z.infer<typeof CreateArgs>;
      res = await gh.write("POST", `/repos/${owner}/${repo}/pulls`, { title: c.title, head: c.head, base: c.base, ...(c.body ? { body: c.body } : {}), ...(c.draft ? { draft: true } : {}) });
    }
    let outcome: ExecuteResult["outcome"];
    let detail: string;
    let url: string | undefined;
    if (res.status === "unreachable") {
      outcome = "unknown";
      detail = `GitHub did not answer (${res.error}); check GitHub before asking again`;
    } else if (res.status >= 200 && res.status < 300) {
      outcome = "succeeded";
      const b = res.body as { html_url?: unknown; sha?: unknown; message?: unknown } | null;
      url = typeof b?.html_url === "string" ? b.html_url : undefined;
      detail = p.action === "github.pr.merge" ? `merged${typeof b?.sha === "string" ? ` as ${b.sha.slice(0, 12)}` : ""}` : p.action === "github.pr.comment" ? "comment posted" : "pull request opened";
    } else if (res.status >= 500) {
      outcome = "unknown";
      detail = `GitHub answered HTTP ${res.status}; check GitHub before asking again`;
    } else {
      outcome = "failed";
      const msg = (res.body as { message?: unknown } | null)?.message;
      detail = `GitHub refused (HTTP ${res.status})${typeof msg === "string" ? `: ${msg.slice(0, 300)}` : ""}`;
    }
    detail = `${detail} (as ${r!.account.label})`;
    const approval = await this.approvals.result(projectId, approvalId, outcome, actor, `${detail}${url ? ` ${url}` : ""} (operation ${operationId})`);
    return { approval, outcome, detail, ...(url ? { url } : {}) };
  }
}
