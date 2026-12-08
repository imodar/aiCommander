import { HttpError } from "../http/errors";
import type { ResolvedGitHub } from "./bindings";

const FROM: Record<ResolvedGitHub["from"], string> = {
  binding: "chosen in the project's GitHub card",
  "git-source": "taken from the project's git source",
  folder: "taken from the work folder's git origin",
};

/**
 * Turns GitHub's bare 404 on a project's repository into a message that names the repository,
 * where Commander got it from, the account and GitHub login it used, and the most likely reason.
 * GitHub answers 404 (not 403) when a credential cannot see a private repository, so the token
 * kind and scopes decide the hint. The token itself never appears.
 */
export async function explainRepoNotFound(r: ResolvedGitHub & { client: NonNullable<ResolvedGitHub["client"]> }): Promise<HttpError> {
  const id = await r.client.identity().catch(() => null);
  const owner = r.repo.split("/")[0] ?? "";
  const ownerExists = await r.client.ownerExists(owner).catch(() => null);
  const who = `account "${r.account.label}"${id?.login ? ` (GitHub login ${id.login})` : ""}`;
  const kind =
    id?.kind === "classic" ? `classic token, scopes: ${id.scopes?.length ? id.scopes.join(", ") : "none"}`
    : id?.kind === "fine-grained" ? "fine-grained token"
    : id?.kind === "app" ? "GitHub App"
    : id?.kind === "oauth" ? "OAuth token"
    : id?.scopes ? `scopes: ${id.scopes.join(", ") || "none"}` : "token type unknown";
  let hint: string;
  if (ownerExists === false) hint = `There is no GitHub user or organization named "${owner}": the repository name is wrong.`;
  else if (id?.kind === "fine-grained")
    hint = `A fine-grained token sees only the repositories of its "Resource owner" that are selected under "Repository access", whatever its permissions. On GitHub > Settings > Developer settings > Fine-grained tokens, edit this token: Resource owner must be ${owner}, and ${r.repo} must be selected (or "All repositories"); for an organization, the organization must also approve the token.`;
  else if (id?.scopes && !id.scopes.includes("repo"))
    hint = `This classic token has no "repo" scope, so GitHub hides every private repository from it. Add the "repo" scope to the token on GitHub, or store a token that has it on the Accounts page.`;
  else if (id?.login && id.login.toLowerCase() !== owner.toLowerCase())
    hint = `${id.login} is not ${owner}: check that ${id.login} is a collaborator of ${r.repo} (or a member of the ${owner} organization with access to it), or bind this project to an account that is.`;
  else hint = `Check the repository name: it may have been renamed, moved or deleted.`;
  const fix = r.from === "binding" ? "" : " To use another repository or account, pick them in the project's GitHub card.";
  return new HttpError(404, "not_found", `GitHub answered 404 for ${r.repo} (${FROM[r.from]}) using ${who}, ${kind}. ${hint}${fix}`.slice(0, 1000));
}
