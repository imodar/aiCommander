import {
  type Account,
  nowTimestamp,
  type Project,
  type ProjectGitHubBinding,
  ProjectGitHubBinding as BindingSchema,
  type ProjectGitHubBindingView,
  type ProjectId,
  type SetProjectGitHubBinding,
} from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { z } from "zod";
import { HttpError } from "../http/errors";
import { type GitHubClient, githubRepoFromUri } from "./client";

/*
 * Per-project GitHub binding (settings/github-bindings.json): the repository
 * a project works on and the stored GitHub account Commander uses for it, so
 * several projects can use several GitHub accounts at the same time. Reads,
 * approval requests and approved writes of a project all resolve through
 * here. A project without a binding falls back to a github.com git source
 * and the server's default connection, as before.
 *
 * Fail closed: when a bound account is removed or has no token, the project
 * reports that and gets no client. It never silently switches to another
 * account, which would act on GitHub under a different identity.
 *
 * Only the binding lives in Commander. The code itself stays on GitHub and on
 * the project's server.
 */

const FILE = ["settings", "github-bindings.json"];
const BindingsFile = z.strictObject({ schemaVersion: z.literal(1), bindings: z.record(z.string(), BindingSchema) });

export interface ResolvedGitHub {
  repo: string;
  from: "binding" | "git-source" | "folder";
  account: { id: string | null; label: string; missing: boolean };
  /** null when no usable connection: see `problem`. */
  client: GitHubClient | null;
  problem?: string;
}

export interface AccountLookup {
  /** A stored GitHub token account, or null if there is none with this id. */
  githubAccount(id: string): Promise<Pick<Account, "id" | "label" | "updatedAt" | "hasSecret"> | null>;
  secretOf(id: Account["id"]): Promise<string>;
}

export function gitSourceRepos(project: Project): string[] {
  const out: string[] = [];
  for (const s of project.sourceRefs) {
    const r = s.kind === "git" ? githubRepoFromUri(s.uri) : null;
    if (r && !out.some((x) => x.toLowerCase() === r.toLowerCase())) out.push(r);
  }
  return out;
}

export class GitHubBindings {
  private readonly clients = new Map<string, { key: string; client: GitHubClient }>();

  constructor(
    private readonly store: CommanderStore,
    private readonly accounts: AccountLookup,
    /** The server default: env configuration, else the active GitHub account. */
    private readonly defaultClient: () => Promise<GitHubClient | null>,
    private readonly makeClient: (tokenSource: () => Promise<string>) => GitHubClient,
  ) {}

  /** The GitHub repository the project's work folder is a checkout of (its origin), when nothing else names one. */
  folderRepo: ((projectId: ProjectId) => Promise<string | null>) | null = null;

  /** What the server default is right now (the env token file, a GitHub App, or the active account's label), for views and errors. */
  defaultLabel: (() => Promise<string | null>) | null = null;

  private async all(): Promise<Record<string, ProjectGitHubBinding>> {
    return (await this.store.files.readJson(FILE, BindingsFile))?.bindings ?? {};
  }

  private async write(fn: (b: Record<string, ProjectGitHubBinding>) => Record<string, ProjectGitHubBinding>): Promise<void> {
    await this.store.files.mutex.run("settings:github-bindings", async () => {
      const next = fn({ ...(await this.all()) });
      await this.store.files.writeJson(FILE, BindingsFile, { schemaVersion: 1, bindings: next });
    });
  }

  async get(projectId: ProjectId): Promise<ProjectGitHubBinding | null> {
    return (await this.all())[projectId] ?? null;
  }

  async set(projectId: ProjectId, input: SetProjectGitHubBinding): Promise<ProjectGitHubBinding> {
    const accountId = input.accountId ?? null;
    if (accountId !== null) {
      const a = await this.accounts.githubAccount(accountId);
      if (!a) throw new HttpError(400, "invalid_input", "accountId must be a GitHub token account on the Accounts page");
      if (!a.hasSecret) throw new HttpError(400, "invalid_input", "that GitHub account has no token stored");
    }
    const binding: ProjectGitHubBinding = { repo: input.repo, accountId, updatedAt: nowTimestamp() };
    await this.write((b) => ({ ...b, [projectId]: binding }));
    return binding;
  }

  async remove(projectId: ProjectId): Promise<void> {
    await this.write((b) => {
      delete b[projectId];
      return b;
    });
  }

  private async accountClient(id: string): Promise<{ client: GitHubClient | null; label: string; missing: boolean }> {
    const a = await this.accounts.githubAccount(id);
    if (!a || !a.hasSecret) return { client: null, label: "removed account", missing: true };
    const key = `${a.id}:${a.updatedAt}`;
    let c = this.clients.get(a.id);
    if (c?.key !== key) {
      c = { key, client: this.makeClient(() => this.accounts.secretOf(a.id)) };
      this.clients.set(a.id, c);
    }
    return { client: c.client, label: a.label, missing: false };
  }

  /** The repository and connection in effect for a project, or null if it has neither a binding nor a github.com source. */
  async resolve(project: Project): Promise<ResolvedGitHub | null> {
    const binding = await this.get(project.id);
    const fromSource = binding ? undefined : gitSourceRepos(project)[0];
    const fromFolder = binding || fromSource ? null : await this.folderRepo?.(project.id).catch(() => null) ?? null;
    const repo = binding?.repo ?? fromSource ?? fromFolder;
    if (!repo) return null;
    const from = binding ? "binding" : fromSource ? "git-source" : "folder";
    if (binding?.accountId) {
      const a = await this.accountClient(binding.accountId);
      return {
        repo,
        from,
        account: { id: binding.accountId, label: a.label, missing: a.missing },
        client: a.client,
        ...(a.missing ? { problem: "the GitHub account bound to this project was removed or has no token; pick another one" } : {}),
      };
    }
    const client = await this.defaultClient();
    return {
      repo,
      from,
      account: { id: null, label: await this.defaultName(), missing: false },
      client,
      ...(client ? {} : { problem: "GitHub is not connected: add a token on the Accounts page" }),
    };
  }

  private async defaultName(): Promise<string> {
    const l = await this.defaultLabel?.().catch(() => null);
    return l ? `server default: ${l}`.slice(0, 120) : "server default";
  }

  /**
   * What a binding would use, before it is saved: the chosen account's client (or the server default)
   * and its label. Null client when no connection is usable, so nothing can be checked.
   */
  async candidate(repo: string, accountId: string | null): Promise<ResolvedGitHub> {
    if (accountId) {
      const a = await this.accountClient(accountId);
      return { repo, from: "binding", account: { id: accountId, label: a.label, missing: a.missing }, client: a.client };
    }
    return { repo, from: "binding", account: { id: null, label: await this.defaultName(), missing: false }, client: await this.defaultClient() };
  }

  async view(project: Project): Promise<ProjectGitHubBindingView> {
    const r = await this.resolve(project);
    return {
      binding: await this.get(project.id),
      effective: r ? { repo: r.repo, from: r.from, account: r.account } : null,
      gitSourceRepos: gitSourceRepos(project),
    };
  }

  /** Account-wide views (repos list) for one stored account. */
  async clientForAccount(id: string): Promise<GitHubClient | null> {
    return (await this.accountClient(id)).client;
  }
}

/** owner/name of a github.com remote URL (https, ssh or scp form), else null. Pure, for tests. */
export function githubRepoFromUrl(url: string): string | null {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}
