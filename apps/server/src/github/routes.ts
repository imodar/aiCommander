import { AccountId, nowTimestamp, ProjectId, SetProjectGitHubBinding } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../app";
import { canAccessProject } from "../auth/principals";
import { HttpError } from "../http/errors";
import { explainRepoNotFound } from "./diagnose";
import { RemoteAgents, RemoteAgentsFile } from "./remote-agents";

const observed = <T>(data: T | null, capability: "supported" | "disabled" = "supported", errors: Array<{ code: string; message: string; retryable: boolean }> = []) => ({
  data,
  source: "adapter:github",
  observedAt: nowTimestamp(),
  freshness: data === null ? "unknown" : "fresh",
  confidence: data === null ? "unknown" : "reported",
  capability,
  errors,
});

const DISABLED = { code: "unsupported", message: "GitHub is not connected: add a token on the Accounts page, or set AICOMMANDER_GITHUB_TOKEN_FILE or AICOMMANDER_GITHUB_APP_* on the server", retryable: false };

/**
 * GitHub routes. Account-wide views are owner-only (`?account=<id>` picks a
 * stored GitHub account, else the server default); a project's repository
 * panel follows that project's read access and its GitHub binding. Only the
 * owner changes a binding. Nothing here writes to GitHub: write operations
 * go through Approvals.
 */
export function registerGitHubRoutes(app: FastifyInstance, ctx: AppContext): void {
  const repoParam = (req: FastifyRequest) => {
    const p = req.params as { owner?: string; repo?: string };
    return `${p.owner ?? ""}/${p.repo ?? ""}`;
  };

  app.get("/api/github/status", async (req) => {
    ctx.requireScope(req, "admin");
    const gh = await accountClient(req);
    if (!gh) return observed(null, "disabled", [DISABLED]);
    return observed(await gh.status());
  });

  // Account-wide views for one stored account (`?account=acc_…`), else the server default.
  const accountClient = async (req: FastifyRequest) => {
    const raw = (req.query as { account?: unknown }).account;
    if (raw === undefined || raw === "") return ctx.githubClient();
    const id = AccountId.safeParse(raw);
    if (!id.success) throw new HttpError(400, "invalid_input", "invalid account id");
    return ctx.githubBindings.clientForAccount(id.data);
  };

  app.get("/api/github/repos", async (req) => {
    ctx.requireScope(req, "admin");
    const gh = await accountClient(req);
    if (!gh) return observed(null, "disabled", [DISABLED]);
    return observed(await gh.repos());
  });

  app.get("/api/github/repos/:owner/:repo/pulls", async (req) => {
    ctx.requireScope(req, "admin");
    const gh = await accountClient(req);
    if (!gh) return observed(null, "disabled", [DISABLED]);
    return observed(await gh.pulls(repoParam(req)));
  });

  app.get("/api/github/repos/:owner/:repo/commits/:sha/checks", async (req) => {
    ctx.requireScope(req, "admin");
    const gh = await accountClient(req);
    if (!gh) return observed(null, "disabled", [DISABLED]);
    return observed(await gh.checks(repoParam(req), (req.params as { sha: string }).sha));
  });

  const projectFor = async (req: FastifyRequest, scope: "read" | "admin") => {
    const principal = ctx.requireScope(req, scope);
    const pid = ProjectId.safeParse((req.params as { pid?: string }).pid);
    if (!pid.success) throw new HttpError(400, "invalid_input", "invalid project id");
    if (!canAccessProject(principal, pid.data)) throw new HttpError(404, "not_found", "project not found");
    const project = await ctx.store.getProject(pid.data);
    if (!project) throw new HttpError(404, "not_found", "project not found");
    return { principal, project };
  };

  app.get("/api/projects/:pid/github", async (req) => {
    const { project } = await projectFor(req, "read");
    const r = await ctx.githubBindings.resolve(project);
    if (!r) return { ...observed(null, "unsupported" as never, [{ code: "unsupported", message: "this project has no GitHub repository: pick one in the project's GitHub card", retryable: false }]), capability: "unsupported" };
    if (!r.client) return observed(null, "disabled", [{ ...DISABLED, message: r.problem ?? DISABLED.message }]);
    const client = r.client;
    try {
      return observed(await client.project(r.repo));
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) throw await explainRepoNotFound({ ...r, client });
      throw e;
    }
  });

  // Agents on other computers that talk through GitHub issues under their own account (read-only).
  const remote = new RemoteAgents(ctx.store);
  app.get("/api/projects/:pid/remote-agents", async (req) => {
    const { project } = await projectFor(req, "read");
    const gh = await ctx.githubBindings.resolve(project).catch(() => null);
    return { agents: await remote.view(project.id, gh) };
  });

  app.put("/api/projects/:pid/remote-agents", async (req) => {
    const { principal, project } = await projectFor(req, "admin");
    const body = RemoteAgentsFile.pick({ agents: true }).safeParse(req.body);
    if (!body.success) throw new HttpError(400, "invalid_input", "agents: a list of { name, login } (login = the agent's GitHub account)");
    const agents = await remote.set(project.id, body.data.agents);
    await ctx.security.record({ type: "remote_agents.changed", outcome: "succeeded", actor: principal.actor, projectId: project.id, detail: agents.map((a) => `${a.name}=${a.login}`).join(", ").slice(0, 300) || "none" });
    return { agents };
  });

  app.get("/api/projects/:pid/remote-agents/:name/issues/:n", async (req) => {
    const { project } = await projectFor(req, "read");
    const { name, n } = req.params as { name: string; n: string };
    const agent = (await remote.list(project.id)).find((a) => a.name === name);
    const num = Number(n);
    if (!agent || !Number.isInteger(num) || num < 1) throw new HttpError(404, "not_found", "no such agent or issue");
    const gh = await ctx.githubBindings.resolve(project);
    if (!gh?.client) throw new HttpError(409, "conflict", gh?.problem ?? "GitHub is not connected: add a token on the Accounts page");
    return gh.client.issueThread(gh.repo, num, 60);
  });

  app.get("/api/projects/:pid/github/binding", async (req) => {
    const { project } = await projectFor(req, "read");
    return { data: await ctx.githubBindings.view(project) };
  });

  const voidGitHubApprovals = async (pid: Parameters<typeof ctx.approvals.invalidateOpen>[0]) => {
    const n = await ctx.approvals.invalidateOpen(pid, (a) => a.action.startsWith("github."), "the project's GitHub repository or account changed after this was requested");
    if (n) ctx.ownerEvents.emit({ type: "approvals.changed", projectId: pid });
    return n;
  };

  app.put("/api/projects/:pid/github/binding", async (req) => {
    const { principal, project } = await projectFor(req, "admin");
    const body = SetProjectGitHubBinding.safeParse(req.body);
    if (!body.success) throw new HttpError(400, "invalid_input", "repo must be owner/name; accountId a GitHub account id or null");
    // Check now, with the account that will be used, that GitHub shows this repository: a wrong
    // name or an account that cannot see it is refused here, on the setup screen, with the reason.
    const cand = await ctx.githubBindings.candidate(body.data.repo, body.data.accountId ?? null);
    let repoName = body.data.repo;
    if (cand.client) {
      const client = cand.client;
      try {
        repoName = (await client.repo(body.data.repo)).fullName;
      } catch (e) {
        if (e instanceof HttpError && e.status === 404) {
          const why = await explainRepoNotFound({ ...cand, client });
          throw new HttpError(400, "invalid_input", `Not saved. ${why.message}`.slice(0, 1000));
        }
        // GitHub unreachable or rate limited: save what was chosen; the project view reports it later.
      }
    }
    if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repoName)) repoName = body.data.repo;
    const before = await ctx.githubBindings.get(project.id);
    const b = await ctx.githubBindings.set(project.id, { ...body.data, repo: repoName });
    // An approval was given for one repository and one identity: a change of either voids the open ones.
    const voided = before?.repo.toLowerCase() === b.repo.toLowerCase() && (before?.accountId ?? null) === (b.accountId ?? null) ? 0 : await voidGitHubApprovals(project.id);
    await ctx.security.record({ type: "github.binding_changed", outcome: "succeeded", actor: principal.actor, projectId: project.id, detail: `${b.repo} via ${b.accountId ?? "server default"}${voided ? `; ${voided} open GitHub approval(s) invalidated` : ""}` });
    ctx.ownerEvents.emit({ type: "github.changed" });
    return { data: await ctx.githubBindings.view(project) };
  });

  app.delete("/api/projects/:pid/github/binding", async (req) => {
    const { principal, project } = await projectFor(req, "admin");
    const had = await ctx.githubBindings.get(project.id);
    await ctx.githubBindings.remove(project.id);
    const voided = had ? await voidGitHubApprovals(project.id) : 0;
    await ctx.security.record({ type: "github.binding_changed", outcome: "succeeded", actor: principal.actor, projectId: project.id, detail: `binding removed${voided ? `; ${voided} open GitHub approval(s) invalidated` : ""}` });
    ctx.ownerEvents.emit({ type: "github.changed" });
    return { data: await ctx.githubBindings.view(project) };
  });
}
