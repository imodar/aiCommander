import type { AccountsView, GitHubRepo, ProjectGitHubBindingView } from "@aicommander/contracts";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ApiRequestError, del, get, getObserved, put, seg } from "../api/client";
import { useOwnerEvents } from "../lib/hooks";
import { Badge, Button, Card, Icon, Loading } from "./ui";

/*
 * Which GitHub repository this project works on, and which stored GitHub
 * account Commander uses for it (GET/PUT/DELETE /api/projects/:pid/github/binding).
 * Each project can use a different account at the same time. Only the owner
 * can change it; everyone with read access sees it. Commander keeps only the
 * binding: the code stays on GitHub and on the project's own server.
 *
 * Self-contained: mount it with <ProjectGitHubCard projectId={id} />.
 */

const input = "px-gutter-sm py-gutter-xs rounded bg-surface-container-lowest border border-outline-variant font-body text-body-md min-w-0";
const errText = (e: unknown) => (e instanceof ApiRequestError ? e.error.message : String(e));
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

/** owner/name from what was typed or pasted: a github.com URL, a clone URL or owner/name.git all work. */
export function normalizeRepo(raw: string): string {
  let t = raw.trim();
  t = t.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com[/:]/i, "").replace(/^git@github\.com:/i, "").replace(/^ssh:\/\/git@github\.com(?::22)?\//i, "");
  t = t.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = t.split("/");
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : t;
}

type View = ProjectGitHubBindingView;

export function ProjectGitHubCard({ projectId, autoEdit, onSaved }: { projectId: string; /** Opens the picker when nothing is chosen yet (new-project wizard). */ autoEdit?: boolean; onSaved?: () => void }) {
  const [view, setView] = useState<View | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<Array<{ id: string; label: string; identity: string | null; active: boolean }>>([]);
  const [repos, setRepos] = useState<string[]>([]);
  const [reposState, setReposState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [reposError, setReposError] = useState<string | null>(null);
  const [repo, setRepo] = useState("");
  const [accountId, setAccountId] = useState<string>("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [tick, setTick] = useState(0);

  useOwnerEvents((type) => {
    if (type === "github.changed" || type === "accounts.changed") setTick((t) => t + 1);
  });

  useEffect(() => {
    const ac = new AbortController();
    get<{ data: View }>(`/api/projects/${seg(projectId)}/github/binding`, ac.signal)
      .then((r) => {
        setView(r.data);
        setLoadError(null);
      })
      .catch((e: unknown) => {
        if (!ac.signal.aborted) setLoadError(errText(e));
      });
    // The accounts list is owner-only; for anyone else the picker stays on the default.
    getObserved<AccountsView>("/api/accounts", ac.signal)
      .then((o) =>
        setAccounts(
          (o.data?.accounts ?? [])
            .filter((a) => a.kind === "github-token" && a.hasSecret)
            .map((a) => ({ id: a.id, label: a.label, identity: a.status.identity ?? null, active: Boolean(a.active) })),
        ),
      )
      .catch(() => {});
    return () => ac.abort();
  }, [projectId, tick]);

  // Repositories the chosen account can see, offered as suggestions.
  useEffect(() => {
    if (!editing) return;
    const ac = new AbortController();
    setReposState("loading");
    setReposError(null);
    getObserved<GitHubRepo[]>(`/api/github/repos${accountId ? `?account=${seg(accountId)}` : ""}`, ac.signal)
      .then((o) => {
        setRepos((o.data ?? []).map((r) => r.fullName));
        setReposState(o.data ? "ready" : "error");
        if (!o.data) setReposError(o.errors?.[0]?.message ?? "this account is not connected");
      })
      .catch((e: unknown) => {
        if (ac.signal.aborted) return;
        setRepos([]);
        setReposState("error");
        setReposError(errText(e));
      });
    return () => ac.abort();
  }, [editing, accountId]);

  const startEdit = () => {
    setRepo(view?.binding?.repo ?? view?.effective?.repo ?? view?.gitSourceRepos[0] ?? "");
    setAccountId(view?.binding?.accountId ?? "");
    setError(null);
    setSaved(false);
    setEditing(true);
  };

  useEffect(() => {
    if (autoEdit && view && !view.binding && !editing && !saved) startEdit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoEdit, view]);

  const suggestions = useMemo(() => [...new Set([...(view?.gitSourceRepos ?? []), ...repos])], [view, repos]);
  const clean = normalizeRepo(repo);
  const valid = REPO_RE.test(clean);
  const activeDefault = accounts.find((a) => a.active) ?? null;
  const inList = suggestions.some((r) => r.toLowerCase() === clean.toLowerCase());

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      const r = await put<{ data: View }>(`/api/projects/${seg(projectId)}/github/binding`, { repo: clean, accountId: accountId || null });
      setView(r.data.data);
      setEditing(false);
      setSaved(true);
      onSaved?.();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const unbind = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await del<{ data: View }>(`/api/projects/${seg(projectId)}/github/binding`);
      setView(r.data.data);
      setEditing(false);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const eff = view?.effective ?? null;
  return (
    <Card aria-label="GitHub repository" className="p-gutter-lg flex flex-col gap-gutter-sm min-w-0">
      <div className="flex items-center justify-between gap-gutter-sm flex-wrap">
        <h3 className="font-headline text-title-md flex items-center gap-gutter-xs">
          <Icon name="merge" /> GitHub repository
        </h3>
        {view && !editing && (
          <Button onClick={startEdit}>
            <Icon name="edit" size={16} /> {eff ? "Change" : "Choose repository"}
          </Button>
        )}
      </div>

      {!view && !loadError && <Loading />}
      {loadError && (
        <p role="alert" className="text-error font-body text-body-md mt-gutter-sm">
          {loadError}
        </p>
      )}

      {view && !editing && (
        <div className="mt-gutter-sm flex flex-col gap-gutter-xs font-body text-body-md">
          {eff ? (
            <>
              <div className="flex items-center gap-gutter-xs flex-wrap">
                <a className="font-mono text-primary hover:underline" href={`https://github.com/${eff.repo}`} target="_blank" rel="noreferrer noopener">
                  {eff.repo}
                </a>
                <Badge tone={eff.from === "binding" ? "success" : "neutral"}>{eff.from === "binding" ? "chosen for this project" : eff.from === "folder" ? "from the work folder's origin" : "from the project's git source"}</Badge>
              </div>
              <div className="flex items-center gap-gutter-xs text-on-surface-variant flex-wrap">
                <Icon name="key" size={16} /> Account: {eff.account.label}
                {eff.account.missing && <Badge tone="error">removed: choose another</Badge>}
              </div>
            </>
          ) : (
            <p className="text-on-surface-variant">No repository yet. Choose the repository this project works on and the GitHub account to use for it.</p>
          )}
          {saved && (
            <p className="text-on-success-container" role="status">
              Saved. Pull requests, approvals and writes for this project now use this repository and account.
            </p>
          )}
          <p className="text-on-surface-variant text-body-sm">Commander keeps only this choice. The code stays on GitHub and on the project's server.</p>
        </div>
      )}

      {view && editing && (
        <form onSubmit={save} className="mt-gutter-sm flex flex-col gap-gutter-sm">
          <label className="flex flex-col gap-1 font-label text-label-md">
            GitHub account
            <select className={input} value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">Server default{activeDefault ? `: ${activeDefault.label}${activeDefault.identity ? ` (${activeDefault.identity})` : ""}` : ""}</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                  {a.identity ? ` (${a.identity})` : ""}
                </option>
              ))}
            </select>
          </label>
          {suggestions.length > 0 && (
            <label className="flex flex-col gap-1 font-label text-label-md">
              Repositories this account can see ({suggestions.length})
              <select className={`${input} font-mono`} value={inList ? (suggestions.find((r) => r.toLowerCase() === clean.toLowerCase()) ?? "") : ""} onChange={(e) => e.target.value && setRepo(e.target.value)}>
                <option value="">Pick one…</option>
                {suggestions.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
          )}
          {reposState === "loading" && <p className="text-on-surface-variant text-body-sm">Loading the repositories this account can see…</p>}
          {reposState === "error" && <p className="text-error text-body-sm">Could not list this account's repositories: {reposError}</p>}
          {reposState === "ready" && suggestions.length === 0 && <p className="text-on-surface-variant text-body-sm">GitHub shows no repositories to this account. Check the token's repository access on GitHub, or pick another account.</p>}
          <label className="flex flex-col gap-1 font-label text-label-md">
            Repository (owner/name, or paste its GitHub link)
            <input
              className={`${input} font-mono`}
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              placeholder="owner/name"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={repo !== "" && !valid}
            />
          </label>
          {repo !== "" && valid && clean !== repo.trim() && <p className="text-on-surface-variant text-body-sm">Will save as {clean}.</p>}
          {reposState === "ready" && valid && !inList && suggestions.length > 0 && <p className="text-on-surface-variant text-body-sm">This account does not list {clean}. Saving checks it with GitHub and tells you why if it cannot see it.</p>}
          {repo !== "" && !valid && <p className="text-error text-body-sm">Use the form owner/name, for example imodar/aiCommander.</p>}
          {error && (
            <p role="alert" className="text-error font-body text-body-md">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-gutter-xs">
            <Button type="submit" variant="primary" disabled={busy || !valid}>
              {busy ? "Saving…" : "Save"}
            </Button>
            <Button onClick={() => setEditing(false)} disabled={busy}>
              Cancel
            </Button>
            {view.binding && (
              <Button onClick={unbind} disabled={busy}>
                <Icon name="link_off" size={16} /> Remove choice
              </Button>
            )}
          </div>
        </form>
      )}
    </Card>
  );
}
