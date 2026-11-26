import { z } from "zod";
import { Timestamp } from "./common";

/**
 * Read-only GitHub views. The server talks to GitHub with a token or a GitHub
 * App configured on the server (file references only); the credential never
 * reaches the browser. Writes are not offered here: they go through Approvals,
 * and GitHub's own rules, reviews and checks stay authoritative.
 */

export const GitHubRepoName = z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/);

export const GitHubStatus = z.strictObject({
  mode: z.enum(["token", "app"]),
  /** Login of the token's user, or the app's slug. */
  account: z.string(),
  /** For a classic token: its OAuth scopes. Fine-grained tokens and apps report none. */
  scopes: z.array(z.string()).optional(),
  installationId: z.number().optional(),
  rateLimit: z.strictObject({ remaining: z.number(), limit: z.number(), resetAt: Timestamp }).optional(),
});
export type GitHubStatus = z.infer<typeof GitHubStatus>;

export const GitHubRepo = z.strictObject({
  fullName: z.string(),
  private: z.boolean(),
  defaultBranch: z.string(),
  description: z.string().nullable(),
  pushedAt: Timestamp.nullable(),
  htmlUrl: z.string(),
  openIssues: z.number(),
});
export type GitHubRepo = z.infer<typeof GitHubRepo>;

export const GitHubCheckSummary = z.strictObject({
  /** success | failure | pending | neutral | none (no checks at all). */
  state: z.enum(["success", "failure", "pending", "neutral", "none"]),
  total: z.number(),
  failing: z.array(z.string()),
  pending: z.array(z.string()),
});
export type GitHubCheckSummary = z.infer<typeof GitHubCheckSummary>;

export const GitHubPull = z.strictObject({
  number: z.number(),
  title: z.string(),
  author: z.string(),
  draft: z.boolean(),
  headRef: z.string(),
  headSha: z.string(),
  baseRef: z.string(),
  updatedAt: Timestamp,
  htmlUrl: z.string(),
  checks: GitHubCheckSummary.optional(),
});
export type GitHubPull = z.infer<typeof GitHubPull>;

export const GitHubCheck = z.strictObject({
  name: z.string(),
  kind: z.enum(["check-run", "status"]),
  status: z.string(),
  conclusion: z.string().nullable(),
  url: z.string().nullable(),
});

export const GitHubChecks = z.strictObject({ sha: z.string(), summary: GitHubCheckSummary, checks: z.array(GitHubCheck) });
export type GitHubChecks = z.infer<typeof GitHubChecks>;

export const ProjectGitHub = z.strictObject({
  repo: GitHubRepo,
  pulls: z.array(GitHubPull),
  defaultBranchChecks: GitHubChecks.nullable(),
});
export type ProjectGitHub = z.infer<typeof ProjectGitHub>;
