import { createSign } from "node:crypto";
import type { GitHubCheckSummary, GitHubChecks, GitHubPull, GitHubRepo, GitHubStatus, ProjectGitHub } from "@aicommander/contracts";
import { HttpError } from "../http/errors";
import { readSecretFile } from "../secrets";

/*
 * Read-only GitHub adapter. Authenticates with a token file or a GitHub App
 * (app id + private key file + installation id), all configured on the
 * server. Reads are GET only; the single write path (`write`) is used only by
 * the approval executor after an owner approval. Requests go only to the configured API origin,
 * redirects are refused, owner/repo names are validated before they reach a
 * URL, and responses are cached briefly to respect rate limits.
 */

export type GitHubConfig =
  | { mode: "token"; tokenFile: string; apiUrl: string }
  /** A token stored through the Accounts page (encrypted vault); read per request, never cached in config. */
  | { mode: "token"; tokenSource: () => Promise<string>; apiUrl: string }
  | { mode: "app"; appId: string; privateKeyFile: string; installationId: number; apiUrl: string };

const REPO_RE = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const CACHE_MS = 30_000;
const MAX_PULLS = 30;
const MAX_PULLS_WITH_CHECKS = 10;

export interface IssueThread {
  number: number;
  title: string;
  state: "open" | "closed";
  url: string;
  updatedAt: string | null;
  commentCount: number;
  comments: Array<{ id: number; author: string; at: string; body: string; url: string }>;
}

export function parseRepo(fullName: string): { owner: string; repo: string } {
  const m = REPO_RE.exec(fullName);
  if (!m || m[2] === "." || m[2] === ".." ) throw new HttpError(400, "invalid_input", "invalid repository name");
  return { owner: m[1]!, repo: m[2]! };
}

/** owner/repo from a git source URI on github.com (https, ssh or git@ form), else null. */
export function githubRepoFromUri(uri: string): string | null {
  const m = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(uri.trim());
  return m ? m[1]! : null;
}

function b64url(b: Buffer | string): string {
  return Buffer.from(b).toString("base64url");
}

interface Raw {
  status: number;
  body: unknown;
  headers: Headers;
}

export class GitHubClient {
  private readonly cache = new Map<string, { at: number; value: Raw }>();
  private readonly etags = new Map<string, { etag: string; body: unknown }>();
  private appToken: { token: string; expiresAt: number } | null = null;
  private lastRate: GitHubStatus["rateLimit"];
  private readonly origin: string;

  constructor(
    private readonly config: GitHubConfig,
    private readonly opts: { fetch?: typeof fetch; now?: () => number; timeoutMs?: number } = {},
  ) {
    const u = new URL(config.apiUrl);
    const loopback = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname);
    if (u.protocol !== "https:" && !(loopback && u.protocol === "http:")) throw new Error("GitHub API URL must be https");
    this.origin = u.origin + u.pathname.replace(/\/$/, "");
  }

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  private async fetchRaw(path: string, auth: string, method: "GET" | "POST" | "PUT" = path.includes("/access_tokens") ? "POST" : "GET", body?: unknown, extra: Record<string, string> = {}): Promise<Raw> {
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(`${this.origin}${path}`, {
        method,
        headers: { authorization: auth, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aicommander", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...extra },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      });
    } catch (e) {
      throw new HttpError(502, "unavailable", `GitHub request failed (${(e as Error).name})`, true);
    }
    const remaining = res.headers.get("x-ratelimit-remaining");
    const limit = res.headers.get("x-ratelimit-limit");
    const reset = res.headers.get("x-ratelimit-reset");
    if (remaining && limit && reset) this.lastRate = { remaining: Number(remaining), limit: Number(limit), resetAt: new Date(Number(reset) * 1000).toISOString() };
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json, headers: res.headers };
  }

  private appJwt(key: string): string {
    const now = Math.floor(this.now() / 1000);
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: (this.config as { appId: string }).appId }));
    const sig = createSign("RSA-SHA256").update(`${head}.${claims}`).sign(key);
    return `${head}.${claims}.${b64url(sig)}`;
  }

  private async auth(): Promise<string> {
    if (this.config.mode === "token") return `Bearer ${"tokenSource" in this.config ? await this.config.tokenSource() : await readSecretFile(this.config.tokenFile, "GitHub token")}`;
    if (this.appToken && this.appToken.expiresAt - 5 * 60_000 > this.now()) return `Bearer ${this.appToken.token}`;
    const key = await readSecretFile(this.config.privateKeyFile, "GitHub App private key", 64 * 1024);
    const r = await this.fetchRaw(`/app/installations/${this.config.installationId}/access_tokens`, `Bearer ${this.appJwt(key)}`);
    const b = r.body as { token?: string; expires_at?: string } | null;
    if (r.status !== 201 || !b?.token) throw new HttpError(502, "unavailable", `GitHub App token request failed (HTTP ${r.status})`, true);
    this.appToken = { token: b.token, expiresAt: Date.parse(b.expires_at ?? "") || this.now() + 30 * 60_000 };
    return `Bearer ${b.token}`;
  }

  private async get(path: string): Promise<Raw> {
    const hit = this.cache.get(path);
    if (hit && this.now() - hit.at < CACHE_MS) return hit.value;
    const r = await this.fetchRaw(path, await this.auth());
    if (r.status === 401) throw new HttpError(502, "unavailable", "GitHub rejected the configured credential (401)");
    if (r.status === 403 || r.status === 429) throw new HttpError(503, "unavailable", `GitHub refused the request (HTTP ${r.status}, likely rate limit or missing permission)`, true);
    if (r.status === 404) throw new HttpError(404, "not_found", "not found on GitHub, or the configured account cannot see it");
    if (r.status >= 400) throw new HttpError(502, "unavailable", `GitHub answered HTTP ${r.status}`, true);
    if (this.cache.size > 500) this.cache.clear();
    this.cache.set(path, { at: this.now(), value: r });
    return r;
  }

  /**
   * A conditional GET (If-None-Match): an unchanged resource costs GitHub's 304, which does not count against
   * the rate limit, and returns the remembered body. For collectors that poll the same paths often.
   */
  private async cget(path: string): Promise<unknown> {
    const hit = this.etags.get(path);
    const r = await this.fetchRaw(path, await this.auth(), "GET", undefined, hit ? { "if-none-match": hit.etag } : {});
    if (r.status === 304 && hit) return hit.body;
    if (r.status === 401) throw new HttpError(502, "unavailable", "GitHub rejected the configured credential (401)");
    if (r.status === 403 || r.status === 429) throw new HttpError(503, "unavailable", `GitHub refused the request (HTTP ${r.status}, likely rate limit or missing permission)`, true);
    if (r.status === 404) throw new HttpError(404, "not_found", "not found on GitHub, or the configured account cannot see it");
    if (r.status >= 400) throw new HttpError(502, "unavailable", `GitHub answered HTTP ${r.status}`, true);
    const etag = r.headers.get("etag");
    if (etag) {
      if (this.etags.size > 3000) this.etags.clear();
      this.etags.set(path, { etag, body: r.body });
    }
    return r.body;
  }

  /** Read-only views for the Factory Control Tower (tower/): conditional, validated, GET only. */
  readonly tower = {
    pulls: async (fullName: string, state: "open" | "closed", page: number, perPage = 100): Promise<Array<Record<string, unknown>>> => {
      const { owner, repo } = parseRepo(fullName);
      const b = await this.cget(`/repos/${owner}/${repo}/pulls?state=${state}&sort=updated&direction=desc&per_page=${Math.min(100, Math.max(1, Math.floor(perPage)))}&page=${Math.max(1, Math.floor(page))}`);
      return Array.isArray(b) ? (b as Array<Record<string, unknown>>) : [];
    },
    /** Open issues (pull requests left out), most recently updated first. */
    issues: async (fullName: string, perPage = 30): Promise<Array<Record<string, unknown>>> => {
      const { owner, repo } = parseRepo(fullName);
      const b = await this.cget(`/repos/${owner}/${repo}/issues?state=open&sort=updated&direction=desc&per_page=${Math.min(100, Math.max(1, Math.floor(perPage)))}`);
      return Array.isArray(b) ? (b as Array<Record<string, unknown>>).filter((x) => !x.pull_request) : [];
    },
    pull: async (fullName: string, n: number): Promise<Record<string, unknown>> => {
      const { owner, repo } = parseRepo(fullName);
      if (!Number.isInteger(n) || n < 1) throw new HttpError(400, "invalid_input", "invalid pull request number");
      return ((await this.cget(`/repos/${owner}/${repo}/pulls/${n}`)) ?? {}) as Record<string, unknown>;
    },
    reviews: async (fullName: string, n: number): Promise<Array<Record<string, unknown>>> => {
      const { owner, repo } = parseRepo(fullName);
      if (!Number.isInteger(n) || n < 1) throw new HttpError(400, "invalid_input", "invalid pull request number");
      const b = await this.cget(`/repos/${owner}/${repo}/pulls/${n}/reviews?per_page=100`);
      return Array.isArray(b) ? (b as Array<Record<string, unknown>>) : [];
    },
    /** Check runs and commit statuses of a commit, with the statuses' descriptions (a gate says why it fails). */
    checks: async (fullName: string, sha: string): Promise<GitHubChecks & { descriptions: Record<string, string> }> => {
      const { owner, repo } = parseRepo(fullName);
      if (!SHA_RE.test(sha)) throw new HttpError(400, "invalid_input", "invalid commit sha");
      const [runs, status] = await Promise.all([this.cget(`/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`), this.cget(`/repos/${owner}/${repo}/commits/${sha}/status`)]);
      const descriptions: Record<string, string> = {};
      for (const st of ((status as { statuses?: Array<Record<string, unknown>> } | null)?.statuses ?? [])) {
        if (typeof st.context === "string" && typeof st.description === "string" && !(st.context in descriptions)) descriptions[st.context] = st.description.slice(0, 300);
      }
      for (const c of ((runs as { check_runs?: Array<Record<string, unknown>> } | null)?.check_runs ?? [])) {
        const out = c.output as { title?: unknown } | null;
        if (typeof c.name === "string" && typeof out?.title === "string" && !(c.name in descriptions)) descriptions[c.name] = out.title.slice(0, 300);
      }
      return { ...GitHubClient.checksOf(sha, runs, status), descriptions };
    },
    /** The commit a branch or sha points at, and its tree. */
    commit: async (fullName: string, ref: string): Promise<{ sha: string; tree: string } | null> => {
      const { owner, repo } = parseRepo(fullName);
      if (!/^[A-Za-z0-9._/-]{1,200}$/.test(ref) || ref.includes("..")) throw new HttpError(400, "invalid_input", "invalid ref");
      const b = (await this.cget(`/repos/${owner}/${repo}/commits/${ref.split("/").map(encodeURIComponent).join("/")}`)) as { sha?: string; commit?: { tree?: { sha?: string } } } | null;
      return b?.sha && SHA_RE.test(b.sha) && b.commit?.tree?.sha && SHA_RE.test(b.commit.tree.sha) ? { sha: b.sha, tree: b.commit.tree.sha } : null;
    },
    tree: async (fullName: string, treeSha: string): Promise<{ truncated: boolean; entries: Array<{ path: string; sha: string; type: string; size: number | null }> }> => {
      const { owner, repo } = parseRepo(fullName);
      if (!SHA_RE.test(treeSha)) throw new HttpError(400, "invalid_input", "invalid tree sha");
      const b = (await this.cget(`/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`)) as { truncated?: boolean; tree?: Array<Record<string, unknown>> } | null;
      return {
        truncated: Boolean(b?.truncated),
        entries: (b?.tree ?? []).map((e) => ({ path: String(e.path ?? ""), sha: String(e.sha ?? ""), type: String(e.type ?? ""), size: typeof e.size === "number" ? e.size : null })),
      };
    },
    /** A file's text by its blob sha (at most maxBytes). */
    blob: async (fullName: string, sha: string, maxBytes = 256 * 1024): Promise<{ text: string; truncated: boolean }> => {
      const { owner, repo } = parseRepo(fullName);
      if (!SHA_RE.test(sha)) throw new HttpError(400, "invalid_input", "invalid blob sha");
      const b = (await this.get(`/repos/${owner}/${repo}/git/blobs/${sha}`)).body as { content?: string; encoding?: string; size?: number } | null;
      const buf = b?.encoding === "base64" ? Buffer.from(String(b.content ?? ""), "base64") : Buffer.from(String(b?.content ?? ""), "utf8");
      return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated: buf.length > maxBytes };
    },
    /** Branch refs under a prefix (e.g. "task/"), in one response. */
    branches: async (fullName: string, prefix: string): Promise<Array<{ name: string; sha: string }>> => {
      const { owner, repo } = parseRepo(fullName);
      if (!/^[A-Za-z0-9._/-]{0,100}$/.test(prefix) || prefix.includes("..")) throw new HttpError(400, "invalid_input", "invalid prefix");
      const b = await this.cget(`/repos/${owner}/${repo}/git/matching-refs/heads/${prefix.split("/").map(encodeURIComponent).join("/")}`);
      return (Array.isArray(b) ? (b as Array<{ ref?: string; object?: { sha?: string } }>) : [])
        .map((r) => ({ name: String(r.ref ?? "").replace(/^refs\/heads\//, ""), sha: String(r.object?.sha ?? "") }))
        .filter((r) => r.name && SHA_RE.test(r.sha));
    },
    /** Whether head is contained in base ("behind"/"identical") or not ("ahead"/"diverged"). */
    compare: async (fullName: string, base: string, head: string): Promise<string | null> => {
      const { owner, repo } = parseRepo(fullName);
      for (const r of [base, head]) if (!/^[A-Za-z0-9._/-]{1,200}$/.test(r) || r.includes("..")) throw new HttpError(400, "invalid_input", "invalid ref");
      const b = (await this.get(`/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1`)).body as { status?: string } | null;
      return typeof b?.status === "string" ? b.status : null;
    },
    rate: () => this.lastRate ?? null,
  };

  static checksOf(sha: string, runs: unknown, status: unknown): GitHubChecks {
    const checks: GitHubChecks["checks"] = [];
    for (const c of ((runs as { check_runs?: Array<Record<string, unknown>> } | null)?.check_runs ?? [])) {
      checks.push({ name: String(c.name), kind: "check-run", status: String(c.status), conclusion: typeof c.conclusion === "string" ? c.conclusion : null, url: typeof c.html_url === "string" ? c.html_url : null });
    }
    for (const s of ((status as { statuses?: Array<Record<string, unknown>> } | null)?.statuses ?? [])) {
      const st = String(s.state);
      checks.push({ name: String(s.context), kind: "status", status: st === "pending" ? "in_progress" : "completed", conclusion: st === "pending" ? null : st, url: typeof s.target_url === "string" ? s.target_url : null });
    }
    return { sha, checks, summary: summarize(checks) };
  }

  /**
   * Who the configured credential is on GitHub, for error messages: login, token kind
   * (by its public prefix, the token itself never leaves this method) and classic scopes.
   */
  async identity(): Promise<{ login: string | null; kind: TokenKind; scopes: string[] | null }> {
    let kind: TokenKind = "app";
    if (this.config.mode === "token") {
      const t = "tokenSource" in this.config ? await this.config.tokenSource() : await readSecretFile(this.config.tokenFile, "GitHub token");
      kind = tokenKind(t);
    }
    const r = await this.fetchRaw(this.config.mode === "token" ? "/user" : "/installation/repositories?per_page=1", await this.auth());
    const scopes = r.headers.get("x-oauth-scopes");
    const login = this.config.mode === "token" ? (r.status === 200 ? String((r.body as { login?: string } | null)?.login ?? "") || null : null) : `app installation ${this.config.installationId}`;
    return { login, kind, scopes: scopes === null ? null : scopes.split(",").map((x) => x.trim()).filter(Boolean) };
  }

  /** Whether a GitHub user or organization of this name exists (public lookup), or null if GitHub did not say. */
  async ownerExists(owner: string): Promise<boolean | null> {
    if (!/^[A-Za-z0-9-]{1,39}$/.test(owner)) return false;
    const r = await this.fetchRaw(`/users/${owner}`, await this.auth()).catch(() => null);
    return r?.status === 200 ? true : r?.status === 404 ? false : null;
  }

  async status(): Promise<GitHubStatus> {
    if (this.config.mode === "token") {
      const r = await this.get("/user");
      const scopes = r.headers.get("x-oauth-scopes");
      return {
        mode: "token",
        account: String((r.body as { login?: string }).login ?? "unknown"),
        ...(scopes !== null ? { scopes: scopes.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
        ...(this.lastRate ? { rateLimit: this.lastRate } : {}),
      };
    }
    const key = await readSecretFile(this.config.privateKeyFile, "GitHub App private key", 64 * 1024);
    const r = await this.fetchRaw("/app", `Bearer ${this.appJwt(key)}`);
    if (r.status !== 200) throw new HttpError(502, "unavailable", `GitHub App lookup failed (HTTP ${r.status})`, true);
    await this.auth();
    return { mode: "app", account: String((r.body as { slug?: string }).slug ?? "app"), installationId: this.config.installationId, ...(this.lastRate ? { rateLimit: this.lastRate } : {}) };
  }

  private static repo(x: Record<string, unknown>): GitHubRepo {
    return {
      fullName: String(x.full_name),
      private: Boolean(x.private),
      defaultBranch: String(x.default_branch ?? "main"),
      description: typeof x.description === "string" ? x.description.slice(0, 500) : null,
      pushedAt: typeof x.pushed_at === "string" ? new Date(x.pushed_at).toISOString() : null,
      htmlUrl: String(x.html_url),
      openIssues: Number(x.open_issues_count ?? 0),
    };
  }

  async repos(): Promise<GitHubRepo[]> {
    if (this.config.mode === "token") {
      // Every repository the token can see (own, collaborator, organization), up to 500, most recently pushed first.
      const out: GitHubRepo[] = [];
      for (let page = 1; page <= 5; page++) {
        const b = (await this.get(`/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member&page=${page}`)).body;
        const list = Array.isArray(b) ? (b as Array<Record<string, unknown>>) : [];
        out.push(...list.map(GitHubClient.repo));
        if (list.length < 100) break;
      }
      return out;
    }
    const r = await this.get("/installation/repositories?per_page=100");
    return ((r.body as { repositories?: Array<Record<string, unknown>> }).repositories ?? []).map(GitHubClient.repo);
  }

  async repo(fullName: string): Promise<GitHubRepo> {
    const { owner, repo } = parseRepo(fullName);
    return GitHubClient.repo((await this.get(`/repos/${owner}/${repo}`)).body as Record<string, unknown>);
  }

  /**
   * An issue used as a channel (an agent on another computer talks through it): its title and
   * state and its last comments, oldest first.
   */
  async issueThread(fullName: string, n: number, keep = 30): Promise<IssueThread> {
    const { owner, repo } = parseRepo(fullName);
    const i = (await this.get(`/repos/${owner}/${repo}/issues/${n}`)).body as Record<string, unknown>;
    const count = typeof i.comments === "number" ? i.comments : 0;
    const per = 50;
    const last = Math.max(1, Math.ceil(count / per));
    const pages = last > 1 && count % per !== 0 && count % per < keep ? [last - 1, last] : [last];
    const raw: Array<Record<string, unknown>> = [];
    for (const page of pages) {
      const b = (await this.get(`/repos/${owner}/${repo}/issues/${n}/comments?per_page=${per}&page=${page}`)).body;
      if (Array.isArray(b)) raw.push(...(b as Array<Record<string, unknown>>));
    }
    const login = (u: unknown) => (u && typeof (u as { login?: unknown }).login === "string" ? (u as { login: string }).login : "unknown");
    return {
      number: n,
      title: String(i.title ?? "").slice(0, 300),
      state: i.state === "closed" ? "closed" : "open",
      url: String(i.html_url ?? ""),
      updatedAt: typeof i.updated_at === "string" ? i.updated_at : null,
      commentCount: count,
      comments: raw.slice(-keep).map((c) => ({
        id: Number(c.id),
        author: login(c.user),
        at: String(c.created_at ?? ""),
        body: String(c.body ?? "").slice(0, 8000),
        url: String(c.html_url ?? ""),
      })),
    };
  }

  /** Issues of a repository a GitHub account takes part in (author, commenter, assignee), latest first. */
  async issuesInvolving(fullName: string, login: string, max = 5): Promise<Array<{ number: number; title: string; state: "open" | "closed"; url: string; updatedAt: string | null }>> {
    parseRepo(fullName);
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) throw new HttpError(400, "invalid_input", "invalid GitHub account name");
    const q = encodeURIComponent(`repo:${fullName} is:issue involves:${login}`);
    const b = (await this.get(`/search/issues?q=${q}&sort=updated&order=desc&per_page=${max}`)).body as { items?: Array<Record<string, unknown>> } | null;
    return (b?.items ?? []).slice(0, max).map((i) => ({
      number: Number(i.number),
      title: String(i.title ?? "").slice(0, 300),
      state: i.state === "closed" ? "closed" : "open",
      url: String(i.html_url ?? ""),
      updatedAt: typeof i.updated_at === "string" ? i.updated_at : null,
    }));
  }

  async checks(fullName: string, sha: string): Promise<GitHubChecks> {
    const { owner, repo } = parseRepo(fullName);
    if (!SHA_RE.test(sha)) throw new HttpError(400, "invalid_input", "invalid commit sha");
    const [runs, status] = await Promise.all([
      this.get(`/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`),
      this.get(`/repos/${owner}/${repo}/commits/${sha}/status`),
    ]);
    return GitHubClient.checksOf(sha, runs.body, status.body);
  }

  async pulls(fullName: string): Promise<GitHubPull[]> {
    const { owner, repo } = parseRepo(fullName);
    const r = await this.get(`/repos/${owner}/${repo}/pulls?state=open&per_page=${MAX_PULLS}&sort=updated&direction=desc`);
    const pulls: GitHubPull[] = (r.body as Array<Record<string, unknown>>).map((p) => {
      const head = p.head as Record<string, unknown>;
      const base = p.base as Record<string, unknown>;
      return {
        number: Number(p.number),
        title: String(p.title).slice(0, 300),
        author: String((p.user as { login?: string } | null)?.login ?? "unknown"),
        draft: Boolean(p.draft),
        headRef: String(head.ref),
        headSha: String(head.sha),
        baseRef: String(base.ref),
        updatedAt: new Date(String(p.updated_at)).toISOString(),
        htmlUrl: String(p.html_url),
      };
    });
    await Promise.all(
      pulls.slice(0, MAX_PULLS_WITH_CHECKS).map(async (p) => {
        if (!SHA_RE.test(p.headSha)) return;
        p.checks = (await this.checks(fullName, p.headSha).catch(() => null))?.summary;
        if (!p.checks) delete p.checks;
      }),
    );
    return pulls;
  }

  async branchHead(fullName: string, branch: string): Promise<string | null> {
    const { owner, repo } = parseRepo(fullName);
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch) || branch.includes("..")) return null;
    const r = await this.get(`/repos/${owner}/${repo}/commits/${branch.split("/").map(encodeURIComponent).join("/")}`).catch(() => null);
    const sha = (r?.body as { sha?: string } | null)?.sha;
    return sha && SHA_RE.test(sha) ? sha : null;
  }

  /** Uncached read of one pull request, for an executor that must see the current head. */
  async pullNow(fullName: string, n: number): Promise<{ state: string; merged: boolean; headSha: string; headRef: string; baseRef: string; htmlUrl: string } | null> {
    const { owner, repo } = parseRepo(fullName);
    const r = await this.fetchRaw(`/repos/${owner}/${repo}/pulls/${n}`, await this.auth());
    if (r.status === 404) return null;
    if (r.status >= 400) throw new HttpError(502, "unavailable", `GitHub answered HTTP ${r.status}`, true);
    const b = r.body as { state?: string; merged?: boolean; head?: { sha?: string; ref?: string }; base?: { ref?: string }; html_url?: string };
    return { state: String(b.state), merged: Boolean(b.merged), headSha: String(b.head?.sha), headRef: String(b.head?.ref), baseRef: String(b.base?.ref), htmlUrl: String(b.html_url) };
  }

  /** Uncached branch head. */
  async branchHeadNow(fullName: string, branch: string): Promise<string | null> {
    const { owner, repo } = parseRepo(fullName);
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch) || branch.includes("..")) return null;
    const r = await this.fetchRaw(`/repos/${owner}/${repo}/branches/${branch.split("/").map(encodeURIComponent).join("/")}`, await this.auth());
    const sha = (r.body as { commit?: { sha?: string } } | null)?.commit?.sha;
    return r.status === 200 && sha && SHA_RE.test(sha) ? sha : null;
  }

  /**
   * The only write path, used solely by the approval executor (github/executor.ts)
   * after an owner approval was consumed. Returns the raw status and body so the
   * executor can report exactly what GitHub said; network failures are "unknown".
   */
  async write(method: "POST" | "PUT", path: string, body: unknown): Promise<{ status: number; body: unknown } | { status: "unreachable"; error: string }> {
    let auth: string;
    try {
      auth = await this.auth();
    } catch (e) {
      return { status: "unreachable", error: (e as Error).message };
    }
    try {
      const r = await this.fetchRaw(path, auth, method, body);
      this.cache.clear();
      return { status: r.status, body: r.body };
    } catch (e) {
      return { status: "unreachable", error: e instanceof HttpError ? e.message : (e as Error).name };
    }
  }

  async project(fullName: string): Promise<ProjectGitHub> {
    const repo = await this.repo(fullName);
    const [pulls, head] = await Promise.all([this.pulls(fullName), this.branchHead(fullName, repo.defaultBranch)]);
    const defaultBranchChecks = head ? await this.checks(fullName, head).catch(() => null) : null;
    return { repo, pulls, defaultBranchChecks };
  }
}

export type TokenKind = "classic" | "fine-grained" | "oauth" | "app" | "unknown";

/** The kind of a GitHub token from its documented public prefix. */
export function tokenKind(token: string): TokenKind {
  const t = token.trim();
  if (t.startsWith("github_pat_")) return "fine-grained";
  if (t.startsWith("ghp_")) return "classic";
  if (t.startsWith("gho_") || t.startsWith("ghu_")) return "oauth";
  if (t.startsWith("ghs_")) return "app";
  return "unknown";
}

export function summarize(checks: GitHubChecks["checks"]): GitHubCheckSummary {
  const failing: string[] = [];
  const pending: string[] = [];
  let neutral = 0;
  for (const c of checks) {
    if (c.status !== "completed") pending.push(c.name);
    else if (["failure", "error", "timed_out", "cancelled", "action_required", "startup_failure"].includes(c.conclusion ?? "")) failing.push(c.name);
    else if (c.conclusion !== "success") neutral++;
  }
  const state = checks.length === 0 ? "none" : failing.length ? "failure" : pending.length ? "pending" : neutral === checks.length ? "neutral" : "success";
  return { state, total: checks.length, failing: failing.slice(0, 50), pending: pending.slice(0, 50) };
}
