import type { CodeActionResult, CodeStatus, ProjectId } from "@aicommander/contracts";
import { shellQuote } from "@aicommander/relay";
import { HttpError } from "../http/errors";
import type { WorkspaceService } from "./service";

/*
 * Getting a project's code onto its server, with git, the way a person would:
 *
 *   - first time: git clone of the project's GitHub repository into the chosen
 *     folder (which must not exist yet, or be empty). It uses the server's own
 *     access to GitHub (a deploy key or a credential helper there); Commander
 *     sends no token and stores no key.
 *   - afterwards: git pull --ff-only on a clean checkout of that repository.
 *     It never merges, rebases, resets or deletes; anything else is refused
 *     with the reason, to be fixed by hand.
 *
 * Edit tasks then work on their own branches inside this checkout, and only the
 * owner sends a branch on to GitHub. Commander keeps nothing of the code.
 */

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const mark = (out: string, key: string): string | null => {
  const m = new RegExp(`^${key} ?(.*)$`, "m").exec(out);
  return m ? m[1]!.trim() : null;
};
const plain = (s: string, max = 2000) => s.replace(/\r/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]+/g, " ").trim().slice(-max);

/** true when a git remote URL is this GitHub repository (https, ssh or scp form, with or without .git). */
export function isRepoRemote(url: string | null, repo: string): boolean {
  if (!url) return false;
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return Boolean(m && m[1]!.toLowerCase() === repo.toLowerCase());
}

export class ProjectCode {
  constructor(
    private readonly workspace: WorkspaceService,
    private readonly repoOf: (projectId: ProjectId) => Promise<string | null>,
  ) {}

  async status(projectId: ProjectId): Promise<CodeStatus> {
    const w = await this.workspace.get(projectId);
    const repo = await this.repoOf(projectId).catch(() => null);
    const base = { repo, git: null, canClone: false, canPull: false };
    if (!w || w.location.kind === "none") return { ...base, state: "no-location", detail: "Choose where this project's code lives first." };
    const p = shellQuote(w.location.path);
    const script = [
      `p=${p}`,
      `if [ ! -e "$p" ]; then echo AIC_MISSING; d=$(dirname -- "$p"); if [ -d "$d" ] && [ -w "$d" ]; then echo AIC_PARENT_OK; fi; exit 0; fi`,
      `cd -- "$p" 2>/dev/null || { echo AIC_NOTDIR; exit 0; }`,
      `if [ -z "$(ls -A 2>/dev/null | head -c 1)" ]; then echo AIC_EMPTY; [ -w . ] && echo AIC_WRITABLE; exit 0; fi`,
      `R=$(pwd -P); if LC_ALL=C git -c core.fsmonitor=false rev-parse --git-dir 2>&1 >/dev/null | grep -q 'dubious ownership'; then echo AIC_FOREIGN; fi`,
      // g reads plumbing only (rev-parse, symbolic-ref, config), so a checkout owned by another user can be looked at.
      // status is never run with safe.directory: it can run the repository's filters. On such a checkout it is refused, and
      // the change count stays unknown.
      `g() { git --no-optional-locks -c core.fsmonitor=false -c "safe.directory=$R" -c "safe.directory=$PWD" "$@"; }`,
      `if g rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo AIC_GIT; c=$(git --no-optional-locks -c core.fsmonitor=false status --porcelain 2>/dev/null) && echo "AIC_CHANGES $(printf '%s' "$c" | grep -v '^?? .aicommander-work/' | grep -c .)"; echo "AIC_BRANCH $(g symbolic-ref -q --short HEAD 2>/dev/null)"; echo "AIC_HEAD $(g rev-parse -q --verify HEAD 2>/dev/null)"; echo "AIC_ORIGIN $(g config --get remote.origin.url 2>/dev/null | head -n 1)"; else echo AIC_OTHER; fi`,
    ].join("\n");
    const r = await this.workspace.locationShell(projectId, script, 30_000);
    const out = r.stdout;
    // Whole-line markers only: an origin URL or branch name cannot pose as one.
    const lines = new Set(out.split("\n").map((l) => l.trim()));
    const has = (m: string) => lines.has(m);
    const hasRepo = Boolean(repo && REPO.test(repo));
    if (has("AIC_MISSING")) {
      const parentOk = has("AIC_PARENT_OK");
      return {
        ...base,
        state: "missing",
        canClone: hasRepo && parentOk,
        detail: parentOk
          ? hasRepo
            ? `The folder does not exist yet. Clone ${repo} into it.`
            : "The folder does not exist yet. Choose the project's GitHub repository to clone it here."
          : "The folder does not exist, and the folder it would be made in is missing or not writable for this login.",
      };
    }
    if (has("AIC_EMPTY")) {
      const writable = has("AIC_WRITABLE");
      return { ...base, state: "empty", canClone: hasRepo && writable, detail: writable ? (hasRepo ? `The folder is empty. Clone ${repo} into it.` : "The folder is empty. Choose the project's GitHub repository to clone it here.") : "The folder is empty but this login cannot write in it." };
    }
    if (has("AIC_NOTDIR")) return { ...base, state: "other", detail: "That path exists but is not a folder this login can open." };
    if (has("AIC_OTHER")) return { ...base, state: "other", detail: "The folder has files but is not a git checkout. Commander does not touch it: choose an empty folder to clone into, or make it a checkout by hand." };
    if (has("AIC_GIT")) {
      const origin = mark(out, "AIC_ORIGIN") || null;
      const branch = mark(out, "AIC_BRANCH") || null;
      const head = mark(out, "AIC_HEAD") || null;
      // No count = git status refused or failed: unknown, so Pull is not offered.
      const counted = mark(out, "AIC_CHANGES") !== null;
      const changes = Number(mark(out, "AIC_CHANGES") ?? 0) || 0;
      const matchesRepo = hasRepo ? isRepoRemote(origin, repo!) : null;
      const foreign = has("AIC_FOREIGN");
      const canPull = !foreign && counted && matchesRepo !== false && Boolean(origin) && Boolean(branch) && changes === 0;
      const detail =
        foreign
          ? `This checkout belongs to another user than the ssh login Commander uses, so git will not pull into it for this login. Commander can still read it (status, agent files). To pull from Commander, use the login that owns the folder.`
          : !counted
            ? "git status could not be read in this checkout, so Pull is not offered."
            : matchesRepo === false
          ? `This checkout's origin is ${origin ?? "not set"}, not ${repo}. Commander will not pull into it.`
          : !branch
            ? "The checkout is not on a branch (detached HEAD)."
            : changes > 0
              ? `A checkout of ${branch} with ${changes} uncommitted change(s): Pull is offered only on a clean checkout.`
              : `A clean checkout on ${branch}${head ? ` at ${head.slice(0, 7)}` : ""}. Pull brings it up to date with GitHub (fast-forward only).`;
      return { repo, state: "git", detail, git: { origin, matchesRepo, branch, head, changes, ...(foreign ? { otherOwner: true } : {}) }, canClone: false, canPull };
    }
    return { ...base, state: "unreachable", detail: plain(r.error ?? r.stderr, 300) || "Could not look at the folder." };
  }

  async clone(projectId: ProjectId, via: "ssh" | "https"): Promise<CodeActionResult> {
    const before = await this.status(projectId);
    if (!before.canClone) throw new HttpError(409, "conflict", `cannot clone here: ${before.detail}`);
    const repo = before.repo!;
    const url = via === "ssh" ? `git@github.com:${repo}.git` : `https://github.com/${repo}.git`;
    const w = (await this.workspace.get(projectId))!;
    if (w.location.kind === "none") throw new HttpError(409, "conflict", "no work location");
    // accept-new: the server learns github.com's key on its first clone, and refuses a changed one afterwards.
    const script = `GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new' git clone --quiet -- ${shellQuote(url)} ${shellQuote(w.location.path)} 2>&1; echo "AIC_EXIT $?"`;
    const r = await this.workspace.locationShell(projectId, script, 15 * 60_000, 256 * 1024);
    const ok = mark(r.stdout, "AIC_EXIT") === "0";
    const output = plain(r.stdout.replace(/^AIC_EXIT.*$/m, "") || r.error || r.stderr);
    const hint = ok ? "" : via === "ssh" ? " The server needs its own access to GitHub: add its public key as a deploy key on the repository (or try https if a credential helper is set up there)." : " The server needs its own access to GitHub over https (a credential helper or gh auth there), or use ssh with a deploy key.";
    return { ok, output: ok ? `Cloned ${repo} with ${via}.` : `${output || "git clone failed"}${hint}`, status: await this.status(projectId) };
  }

  async pull(projectId: ProjectId): Promise<CodeActionResult> {
    const before = await this.status(projectId);
    if (!before.canPull) throw new HttpError(409, "conflict", `cannot pull: ${before.detail}`);
    const w = (await this.workspace.get(projectId))!;
    if (w.location.kind === "none") throw new HttpError(409, "conflict", "no work location");
    const script = `cd -- ${shellQuote(w.location.path)} || exit 3\nGIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -o BatchMode=yes' git pull --ff-only origin "$(git symbolic-ref -q --short HEAD)" 2>&1; echo "AIC_EXIT $?"`;
    const r = await this.workspace.locationShell(projectId, script, 10 * 60_000, 256 * 1024);
    const ok = mark(r.stdout, "AIC_EXIT") === "0";
    const output = plain(r.stdout.replace(/^AIC_EXIT.*$/m, "") || r.error || r.stderr);
    return { ok, output: ok ? output || "Up to date." : `${output || "git pull failed"} Nothing was changed: fix it by hand on the server if the branches have split.`, status: await this.status(projectId) };
  }
}
