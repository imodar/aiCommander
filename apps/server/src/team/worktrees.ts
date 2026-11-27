import type { ProjectId, TaskId, TaskWork } from "@aicommander/contracts";
import { shellQuote } from "@aicommander/relay";

/**
 * Each edit task works on its own copy of the project: a git worktree on its own branch, under
 * `<repo>/.aicommander-work/<task>` in the project's work location (added to the checkout's
 * local git exclude, so the main checkout never shows it). Nothing a member does touches the
 * shared folder or another member's copy:
 *
 *   - a top-level task starts from the main checkout's last commit;
 *   - a piece starts from its parent's branch, and is merged back into it when the pieces end;
 *     a piece that does not merge cleanly is handed to the parent as a diff to redo by hand;
 *   - only the owner sends a top-level branch on (push, then a pull request through Approvals),
 *     or discards it, which leaves the project exactly as it was.
 *
 * The steps run with git in the work location (this machine, or the project's server over ssh).
 * They are serialized per project by the caller, so two tasks never race on the same repository.
 *
 * Limit: the copy keeps a member's file edits out of the shared folder (Claude Code edits only
 * under its working folder). Commands the owner allows in work mode run unsandboxed, so keep that
 * list to commands that act on the current folder (tests, builds), not ones that take paths.
 */

export type Shell = (projectId: ProjectId, script: string, timeoutMs?: number) => Promise<{ code: number | null; stdout: string; stderr: string; error?: string }>;

export const WORK_DIR = ".aicommander-work";
const q = shellQuote;
const SHA = /^[0-9a-f]{40}$/;

export const branchOf = (taskId: TaskId) => `aicommander/task-${taskId.slice(5)}` as TaskWork["branch"];

/** One marked value from a script's output. */
const mark = (out: string, key: string): string | null => {
  const m = new RegExp(`^${key} ?(.*)$`, "m").exec(out);
  return m ? m[1]!.trim() : null;
};
const why = (r: { stderr: string; error?: string }, fallback: string) => (r.error ?? r.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300)) || fallback;

export class Worktrees {
  constructor(private readonly shell: Shell) {}

  /**
   * Makes the task's copy. `from` is the parent's copy for a piece; absent = the main
   * checkout's HEAD. Returns the copy and the folder the member works in (the same sub-folder of
   * the repository as the work location itself), or a plain reason.
   */
  async prepare(projectId: ProjectId, taskId: TaskId, from?: TaskWork): Promise<{ ok: true; work: TaskWork; cwd: string } | { ok: false; reason: string }> {
    const branch = branchOf(taskId);
    const rel = `${WORK_DIR}/${taskId}`;
    const script = [
      `top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo AIC_NOT_GIT; exit 0; }`,
      `prefix=$(git rev-parse --show-prefix)`,
      `cd -- "$top" || exit 3`,
      `ex=$(git rev-parse --git-path info/exclude) && mkdir -p -- "$(dirname -- "$ex")" && { grep -qxF ${q(`/${WORK_DIR}/`)} "$ex" 2>/dev/null || printf '%s\\n' ${q(`/${WORK_DIR}/`)} >> "$ex"; }`,
      from ? `base=$(git rev-parse --verify -q ${q(`refs/heads/${from.branch}^{commit}`)}) || { echo AIC_NO_BASE; exit 0; }` : `base=$(git rev-parse --verify -q 'HEAD^{commit}') || { echo AIC_NO_COMMIT; exit 0; }`,
      `bb=$(git symbolic-ref -q --short HEAD || true)`,
      `if [ -d ${q(rel)} ]; then echo AIC_REUSED; else git worktree add -q -b ${q(branch)} ${q(rel)} "$base" >&2 || exit 4; fi`,
      `echo "AIC_TOP $top"`,
      `echo "AIC_PREFIX $prefix"`,
      `echo "AIC_BASE $base"`,
      `echo "AIC_BB $bb"`,
    ].join("\n");
    const r = await this.shell(projectId, script);
    if (r.stdout.includes("AIC_NOT_GIT")) return { ok: false, reason: "the work location is not a git checkout, and edit tasks only run on their own copy of a git checkout" };
    if (r.stdout.includes("AIC_NO_COMMIT")) return { ok: false, reason: "the work location's repository has no commit yet to start a copy from" };
    if (r.stdout.includes("AIC_NO_BASE")) return { ok: false, reason: "the parent task's branch is gone" };
    const top = mark(r.stdout, "AIC_TOP");
    const base = mark(r.stdout, "AIC_BASE");
    if (r.code !== 0 || !top || !base || !SHA.test(base)) return { ok: false, reason: `the task's own copy could not be made: ${why(r, "git failed")}` };
    const prefix = (mark(r.stdout, "AIC_PREFIX") ?? "").replace(/\/+$/, "");
    const dir = `${top}/${rel}`;
    const bb = mark(r.stdout, "AIC_BB");
    return {
      ok: true,
      work: { branch, baseBranch: from ? from.branch : bb || null, baseSha: base, root: top, dir, state: "ready" },
      cwd: prefix ? `${dir}/${prefix}` : dir,
    };
  }

  /** Commits what the member changed in its copy and reads what differs from the base. */
  async commit(projectId: ProjectId, work: TaskWork, who: string, message: string): Promise<{ ok: true; headSha: string; changes: string; empty: boolean } | { ok: false; reason: string }> {
    const script = [
      `cd -- ${q(work.dir)} || exit 3`,
      `git add -A || exit 4`,
      `if ! git diff --cached --quiet; then git -c user.name=${q(who.slice(0, 60))} -c user.email=aicommander@localhost commit -q --no-verify -m ${q(message.slice(0, 200))} >&2 || exit 5; fi`,
      `echo "AIC_HEAD $(git rev-parse HEAD)"`,
      `echo AIC_STAT`,
      `git diff --stat=120 ${q(work.baseSha)} HEAD | tail -n 40`,
    ].join("\n");
    const r = await this.shell(projectId, script);
    const head = mark(r.stdout, "AIC_HEAD");
    if (r.code !== 0 || !head || !SHA.test(head)) return { ok: false, reason: `the task's changes could not be saved on its branch: ${why(r, "git failed")}` };
    const changes = r.stdout.split("AIC_STAT").slice(1).join("").trim().slice(0, 4000);
    return { ok: true, headSha: head, changes, empty: changes === "" };
  }

  /** Merges finished pieces into the parent's copy. A piece that conflicts is left out, with its diff. */
  async mergePieces(projectId: ProjectId, parent: TaskWork, pieces: { id: TaskId; title: string; work: TaskWork }[]): Promise<Map<TaskId, { merged: true } | { merged: false; diff: string }>> {
    const out = new Map<TaskId, { merged: true } | { merged: false; diff: string }>();
    for (const p of pieces) {
      const script = [
        `cd -- ${q(parent.dir)} || exit 3`,
        `if git -c user.name=aiCommander -c user.email=aicommander@localhost merge -q --no-ff --no-edit -m ${q(`Merge piece: ${p.title}`.slice(0, 200))} ${q(`refs/heads/${p.work.branch}`)} >/dev/null 2>&1; then echo AIC_MERGED; else git merge --abort >/dev/null 2>&1; echo AIC_CONFLICT; git diff ${q(p.work.baseSha)} ${q(`refs/heads/${p.work.branch}`)} | head -c 20000; fi`,
      ].join("\n");
      const r = await this.shell(projectId, script);
      if (r.code === 0 && r.stdout.startsWith("AIC_MERGED")) out.set(p.id, { merged: true });
      else out.set(p.id, { merged: false, diff: r.stdout.replace(/^AIC_CONFLICT\n?/, "").slice(0, 20_000) || why(r, "the merge failed") });
    }
    return out;
  }

  /** Removes the copy and, unless kept, its branch. Leaves the main checkout as it was. */
  async remove(projectId: ProjectId, work: TaskWork, keepBranch = false): Promise<{ ok: boolean; reason?: string }> {
    const script = [
      `cd -- ${q(work.root)} || exit 3`,
      `if [ -d ${q(work.dir)} ]; then git worktree remove --force ${q(work.dir)} >&2 || exit 4; fi`,
      `git worktree prune >/dev/null 2>&1`,
      keepBranch ? `true` : `if git rev-parse --verify -q ${q(`refs/heads/${work.branch}`)} >/dev/null; then git branch -D ${q(work.branch)} >/dev/null || exit 5; fi`,
    ].join("\n");
    const r = await this.shell(projectId, script);
    return r.code === 0 ? { ok: true } : { ok: false, reason: why(r, "git failed") };
  }

  /** The branch's commit in the work location, or null when it is gone. */
  async headOf(projectId: ProjectId, work: TaskWork): Promise<string | null> {
    const r = await this.shell(projectId, `cd -- ${q(work.root)} || exit 3\necho "AIC_HEAD $(git rev-parse --verify -q ${q(`refs/heads/${work.branch}`)})"`);
    const head = mark(r.stdout, "AIC_HEAD");
    return head && SHA.test(head) ? head : null;
  }

  /**
   * Pushes the branch to the project's GitHub repository. The checkout's push URL for `origin`
   * must be exactly that repository on github.com; the push then goes to that checked URL (never
   * to whatever `origin` resolves to later). Uses the work location's own git credentials;
   * Commander holds none, and git never prompts.
   */
  async push(projectId: ProjectId, work: TaskWork, repo: string, headSha: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const r = await this.shell(projectId, `cd -- ${q(work.root)} || exit 3\necho "AIC_PUSHURL $(git remote get-url --push origin 2>/dev/null)"`);
    const url = mark(r.stdout, "AIC_PUSHURL") ?? "";
    if (!isRepoUrl(url, repo)) return { ok: false, reason: `the work location's origin push URL is not github.com/${repo}` };
    if (!SHA.test(headSha)) return { ok: false, reason: "invalid commit" };
    const p = await this.shell(projectId, `cd -- ${q(work.root)} || exit 3\nGIT_TERMINAL_PROMPT=0 git push -q -- ${q(url)} ${q(`${headSha}:refs/heads/${work.branch}`)} >&2`, 180_000);
    if (p.code !== 0) return { ok: false, reason: `git push failed: ${why(p, "unknown error")}` };
    return { ok: true };
  }

  /** Removes what a failed or interrupted `prepare` may have left (its worktree and branch). */
  async cleanup(projectId: ProjectId, taskId: TaskId): Promise<void> {
    const rel = `${WORK_DIR}/${taskId}`;
    const branch = branchOf(taskId);
    await this.shell(
      projectId,
      [
        `top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0`,
        `cd -- "$top" || exit 0`,
        `[ -d ${q(rel)} ] && git worktree remove --force ${q(rel)} >/dev/null 2>&1`,
        `git worktree prune >/dev/null 2>&1`,
        `git rev-parse --verify -q ${q(`refs/heads/${branch}`)} >/dev/null && git branch -D ${q(branch)} >/dev/null 2>&1`,
        `exit 0`,
      ].join("\n"),
    );
  }
}

/** Exactly github.com/<owner>/<repo>, over https or ssh: no other host, no look-alike. */
export function isRepoUrl(url: string, repo: string): boolean {
  const m = /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return !!m && m[1]!.toLowerCase() === repo.toLowerCase();
}
