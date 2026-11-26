import { nowTimestamp, ProjectId } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../app";
import { canAccessProject } from "../auth/principals";
import { HttpError } from "../http/errors";
import { githubRepoFromUri } from "./client";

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
 * Read-only GitHub routes. Account-wide views are owner-only; a project's
 * repository panel follows that project's read access. Nothing here writes
 * to GitHub: write operations go through Approvals.
 */
export function registerGitHubRoutes(app: FastifyInstance, ctx: AppContext): void {
  const repoParam = (req: FastifyRequest) => {
    const p = req.params as { owner?: string; repo?: string };
    return `${p.owner ?? ""}/${p.repo ?? ""}`;
  };

  app.get("/api/github/status", async (req) => {
    ctx.requireScope(req, "admin");
    const gh = await ctx.githubClient();
    if (!gh) return observed(null, "disabled", [DISABLED]);
    return observed(await gh.status());
  });

  app.get("/api/github/repos", async (req) => {
    ctx.requireScope(req, "admin");
    const gh = await ctx.githubClient();
    if (!gh) return observed(null, "disabled", [DISABLED]);
    return observed(await gh.repos());
  });

  app.get("/api/github/repos/:owner/:repo/pulls", async (req) => {
    ctx.requireScope(req, "admin");
    const gh = await ctx.githubClient();
    if (!gh) return observed(null, "disabled", [DISABLED]);
    return observed(await gh.pulls(repoParam(req)));
  });

  app.get("/api/github/repos/:owner/:repo/commits/:sha/checks", async (req) => {
    ctx.requireScope(req, "admin");
    const gh = await ctx.githubClient();
    if (!gh) return observed(null, "disabled", [DISABLED]);
    return observed(await gh.checks(repoParam(req), (req.params as { sha: string }).sha));
  });

  app.get("/api/projects/:pid/github", async (req) => {
    const principal = ctx.requireScope(req, "read");
    const pid = ProjectId.safeParse((req.params as { pid?: string }).pid);
    if (!pid.success) throw new HttpError(400, "invalid_input", "invalid project id");
    if (!canAccessProject(principal, pid.data)) throw new HttpError(404, "not_found", "project not found");
    const project = await ctx.store.getProject(pid.data);
    if (!project) throw new HttpError(404, "not_found", "project not found");
    const repo = project.sourceRefs.map((s) => (s.kind === "git" ? githubRepoFromUri(s.uri) : null)).find(Boolean) ?? null;
    if (!repo) return { ...observed(null, "unsupported" as never, [{ code: "unsupported", message: "this project has no github.com git source", retryable: false }]), capability: "unsupported" };
    const gh = await ctx.githubClient();
    if (!gh) return observed(null, "disabled", [DISABLED]);
    return observed(await gh.project(repo));
  });
}
