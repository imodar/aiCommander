import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { BrowseResult, BrowseTarget } from "@aicommander/contracts";
import { shellQuote } from "@aicommander/relay";
import { HttpError } from "../http/errors";
import type { WorkspaceService } from "../workspace/service";
import type { SshServers } from "./ssh-servers";

/*
 * Folder browsing for choosing a project's work location. Read-only and
 * restricted: only sub-folder names are listed (never files or their
 * contents), hidden folders are left out, and only inside the allowed roots:
 * AICOMMANDER_WORKSPACE_ROOTS on this machine, AICOMMANDER_REMOTE_BROWSE_ROOTS
 * on a server over ssh ("~" is that login's home). Symlinks are resolved
 * before the check, so a link cannot lead outside.
 */

const MAX_ENTRIES = 300;

function isInside(root: string, p: string): boolean {
  const rel = path.posix.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.posix.isAbsolute(rel));
}

const rootOf = (roots: string[], p: string) => roots.filter((r) => isInside(r, p)).sort((a, b) => b.length - a.length)[0] ?? null;

function parentWithin(roots: string[], p: string): string | null {
  const root = rootOf(roots, p);
  if (!root || root === p) return null;
  return path.posix.dirname(p);
}

/** A root as a shell word: "~" becomes the login's $HOME. */
function remoteRootWord(r: string): string {
  if (r === "~") return '"$HOME"';
  if (r.startsWith("~/")) return `"$HOME"/${shellQuote(r.slice(2))}`;
  return shellQuote(r);
}

export class FolderBrowser {
  constructor(
    private readonly workspace: WorkspaceService,
    private readonly ssh: SshServers,
    private readonly remoteRoots: string[],
  ) {}

  async browse(target: BrowseTarget, p?: string): Promise<BrowseResult> {
    return target.kind === "local" ? this.local(p) : this.remote(target, p);
  }

  private async local(p?: string): Promise<BrowseResult> {
    const roots: string[] = [];
    for (const r of this.workspace.localRoots) {
      const real = await realpath(r).catch(() => null);
      if (real && !roots.includes(real)) roots.push(real);
    }
    if (!roots.length) throw new HttpError(409, "conflict", "no folders are allowed on this machine yet (AICOMMANDER_WORKSPACE_ROOTS)");
    if (!p) return { path: null, parent: null, roots, isGit: false, empty: false, entries: [], truncated: false };
    const real = await realpath(p).catch(() => null);
    if (!real) throw new HttpError(404, "not_found", "that folder does not exist");
    if (!rootOf(roots, real)) throw new HttpError(400, "invalid_input", "that folder is outside the folders this server allows");
    const dirents = await readdir(real, { withFileTypes: true }).catch(() => {
      throw new HttpError(400, "invalid_input", "that folder cannot be read");
    });
    const entries: BrowseResult["entries"] = [];
    let truncated = false;
    for (const d of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!d.isDirectory() || d.name.startsWith(".") || /[\x00-\x1f\x7f]/.test(d.name)) continue;
      if (entries.length >= MAX_ENTRIES) {
        truncated = true;
        break;
      }
      entries.push({ name: d.name, git: Boolean(await lstat(path.join(real, d.name, ".git")).catch(() => null)) });
    }
    const isGit = Boolean(await lstat(path.join(real, ".git")).catch(() => null));
    return { path: real, parent: parentWithin(roots, real), roots, isGit, empty: dirents.length === 0, entries, truncated };
  }

  private async remote(t: { destination: string; port?: number | undefined }, p?: string): Promise<BrowseResult> {
    if (!this.remoteRoots.length) throw new HttpError(409, "conflict", "browsing servers is switched off (AICOMMANDER_REMOTE_BROWSE_ROOTS is empty)");
    const lines = [
      // Each root, resolved there; a root that does not exist is left out.
      `for r in ${this.remoteRoots.map(remoteRootWord).join(" ")}; do (cd -- "$r" 2>/dev/null && printf 'AIC_ROOT %s\\n' "$(pwd -P)"); done`,
    ];
    if (p) {
      lines.push(
        `cd -- ${shellQuote(p)} 2>/dev/null || { echo AIC_NODIR; exit 0; }`,
        `printf 'AIC_REAL %s\\n' "$(pwd -P)"`,
        `[ -e .git ] && echo AIC_ISGIT`,
        `[ -z "$(ls -A 2>/dev/null | head -c 1)" ] && echo AIC_EMPTY`,
        `for d in *; do case $d in *[[:cntrl:]]*) continue;; esac; [ -d "$d" ] && [ ! -L "$d" ] || continue; g=0; [ -e "$d/.git" ] && g=1; printf 'AIC_D %s %s\\n' "$g" "$d"; done | head -n ${MAX_ENTRIES + 1}`,
      );
    }
    lines.push("echo AIC_END");
    const r = await this.ssh.run(t, lines.join("\n"), 30_000, 256 * 1024);
    const out = r.stdout.split("\n");
    if (!out.includes("AIC_END") && !out.includes("AIC_NODIR")) {
      const why = (r.error ?? r.stderr).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 300);
      throw new HttpError(502, "unavailable", `could not reach the server: ${why || "ssh failed"}. Add the server on the Servers page first (it trusts its host key and shows this machine's public key).`);
    }
    // Roots are printed first; nothing after the first line about the folder itself can add one.
    const firstOther = out.findIndex((l) => !l.startsWith("AIC_ROOT "));
    const roots = [...new Set(out.slice(0, firstOther < 0 ? out.length : firstOther).filter((l) => l.startsWith("AIC_ROOT /")).map((l) => l.slice(9)))];
    if (!p) return { path: null, parent: null, roots, isGit: false, empty: false, entries: [], truncated: false };
    if (out.includes("AIC_NODIR")) throw new HttpError(404, "not_found", "that folder does not exist on the server");
    const real = out.find((l) => l.startsWith("AIC_REAL /"))?.slice(9) ?? null;
    if (!real || !rootOf(roots, real)) throw new HttpError(400, "invalid_input", `that folder is outside the folders allowed for browsing (${this.remoteRoots.join(", ")})`);
    const all = out.filter((l) => /^AIC_D [01] /.test(l)).map((l) => ({ name: l.slice(8), git: l[6] === "1" })).filter((e) => !/[\x00-\x1f\x7f]/.test(e.name));
    const entries = all.filter((e) => e.name && !e.name.startsWith(".") && !e.name.includes("/")).slice(0, MAX_ENTRIES);
    return { path: real, parent: parentWithin(roots, real), roots, isGit: out.includes("AIC_ISGIT"), empty: out.includes("AIC_EMPTY"), entries, truncated: all.length > MAX_ENTRIES };
  }
}
