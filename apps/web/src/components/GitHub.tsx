import type { GitHubCheckSummary, GitHubPull } from "@aicommander/contracts";
import { type FormEvent, type ReactNode, useState } from "react";
import { Link } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";
import { Badge, Button, Card, ErrorState, Icon, Loading, type Tone } from "./ui";

const checkTone: Record<GitHubCheckSummary["state"], Tone> = { success: "success", failure: "error", pending: "warning", neutral: "neutral", none: "neutral" };
const checkLabel: Record<GitHubCheckSummary["state"], string> = { success: "checks pass", failure: "checks fail", pending: "checks running", neutral: "checks neutral", none: "no checks" };

export function Checks({ c }: { c: GitHubCheckSummary | undefined | null }) {
  if (!c) return <Badge>checks unknown</Badge>;
  const title = c.failing.length ? `Failing: ${c.failing.join(", ")}` : c.pending.length ? `Running: ${c.pending.join(", ")}` : undefined;
  return <Badge tone={checkTone[c.state]} dot {...(title ? { title } : {})}>{checkLabel[c.state]}{c.total ? ` (${c.total})` : ""}</Badge>;
}

export function PullList({ pulls, actions }: { pulls: GitHubPull[]; actions?: (p: GitHubPull) => ReactNode }) {
  if (!pulls.length) return <p className="font-body text-body-sm text-on-surface-variant">No open pull requests.</p>;
  return (
    <ul className="flex flex-col divide-y divide-outline-variant">
      {pulls.map((p) => (
        <li key={p.number} className="py-gutter-xs flex flex-wrap items-center justify-between gap-gutter-sm">
          <a href={p.htmlUrl} target="_blank" rel="noreferrer noopener" className="font-body text-body-md text-primary min-w-0 truncate">
            #{p.number} {p.title}
          </a>
          <span className="flex flex-wrap items-center gap-gutter-xs">
            {p.draft && <Badge>draft</Badge>}
            <Checks c={p.checks} />
            <span className="font-label text-label-sm text-on-surface-variant">{p.author}, {relativeTime(p.updatedAt)}</span>
          </span>
          {actions && <div className="basis-full">{actions(p)}</div>}
        </li>
      ))}
    </ul>
  );
}

/** Connections page: which account the server uses, and what it can see. Read-only. */
export function GitHubConnection() {
  const [status, reloadStatus] = useObserved((s) => api.githubStatus(s), []);
  const enabled = status.state === "ready" && status.observed.capability === "supported";
  const [repos, reloadRepos] = useObserved(enabled ? (s) => api.githubRepos(s) : null, [enabled]);
  const [open, setOpen] = useState<string | null>(null);
  const [pulls] = useObserved(open ? (s) => api.githubPulls(open, s) : null, [open]);
  const st = status.state === "ready" ? status.data : null;
  return (
    <Card className="p-gutter-lg flex flex-col gap-gutter-sm">
      <div className="flex items-center justify-between gap-gutter-sm">
        <h2 className="flex items-center gap-gutter-xs font-title text-title-md"><Icon name="merge" className="text-on-surface-variant" /> GitHub</h2>
        {status.state === "loading" ? <Badge>checking</Badge> : enabled ? <Badge tone="success" dot>connected, read-only</Badge> : <Badge tone="warning" dot>not configured</Badge>}
      </div>
      {status.state === "loading" && <Loading label="Asking GitHub who we are…" />}
      {status.state === "error" && <ErrorState error={status.error} onRetry={reloadStatus} what="GitHub" />}
      {status.state === "ready" && !enabled && (
        <p className="font-body text-body-sm text-on-surface-variant">
          {status.observed.errors[0]?.message ?? "GitHub is not configured."} The token or app key is a file on the server; it is never entered in or sent to the browser.
        </p>
      )}
      {st && (
        <dl className="grid gap-gutter-xs font-body text-body-sm sm:grid-cols-[10rem_1fr]">
          <dt className="text-on-surface-variant">Account</dt>
          <dd>{st.account} ({st.mode === "app" ? `GitHub App, installation ${st.installationId}` : "token"})</dd>
          {st.scopes && (
            <>
              <dt className="text-on-surface-variant">Token scopes</dt>
              <dd className="flex flex-wrap gap-gutter-xs">{st.scopes.length ? st.scopes.map((s) => <Badge key={s}>{s}</Badge>) : "none reported (fine-grained token)"}</dd>
            </>
          )}
          {st.rateLimit && (
            <>
              <dt className="text-on-surface-variant">Rate limit</dt>
              <dd>{st.rateLimit.remaining} of {st.rateLimit.limit} left</dd>
            </>
          )}
        </dl>
      )}
      {enabled && repos.state === "loading" && <Loading label="Listing repositories…" />}
      {enabled && repos.state === "error" && <ErrorState error={repos.error} onRetry={reloadRepos} what="repositories" />}
      {enabled && repos.state === "ready" && (
        <div className="flex flex-col gap-gutter-xs border-t border-outline-variant pt-gutter-sm">
          <span className="font-label text-label-sm text-on-surface-variant">Repositories this account can see ({repos.data?.length ?? 0})</span>
          <ul className="flex flex-col divide-y divide-outline-variant">
            {(repos.data ?? []).map((r) => (
              <li key={r.fullName} className="py-gutter-xs flex flex-col gap-gutter-xs">
                <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
                  <button type="button" onClick={() => setOpen(open === r.fullName ? null : r.fullName)} className="font-body text-body-md text-primary text-start" aria-expanded={open === r.fullName}>
                    {r.fullName}
                  </button>
                  <span className="flex items-center gap-gutter-xs">
                    {r.private && <Badge>private</Badge>}
                    <span className="font-label text-label-sm text-on-surface-variant">pushed {relativeTime(r.pushedAt ?? undefined)}</span>
                  </span>
                </div>
                {open === r.fullName && (pulls.state === "loading" ? <Loading label="Open pull requests…" /> : pulls.state === "error" ? <p className="font-body text-body-sm text-error">{pulls.error.error.message}</p> : <PullList pulls={pulls.data ?? []} />)}
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="font-label text-label-sm text-on-surface-variant border-t border-outline-variant pt-gutter-xs">
        Read-only here. Merges, comments and new pull requests go through the Approval Center, and GitHub's own reviews, rules and checks stay in charge.
      </p>
    </Card>
  );
}

/** A project's repository: open PRs and checks on the default branch. Only for github.com git sources. */
export function ProjectRepoPanel({ projectId }: { projectId: string }) {
  const [load, reload] = useObserved((s) => api.projectGitHub(projectId, s), [projectId]);
  if (load.state === "ready" && load.observed.capability === "unsupported") return null;
  const d = load.state === "ready" ? load.data : null;
  return (
    <Card className="p-gutter-lg flex flex-col gap-gutter-sm">
      <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
        <h2 className="flex items-center gap-gutter-xs font-title text-title-md"><Icon name="merge" className="text-on-surface-variant" /> Repository</h2>
        {d && (
          <span className="flex items-center gap-gutter-xs">
            <span className="font-label text-label-sm text-on-surface-variant">{d.repo.defaultBranch}</span>
            <Checks c={d.defaultBranchChecks?.summary} />
          </span>
        )}
      </div>
      {load.state === "loading" && <Loading label="Reading the repository from GitHub…" />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="repository" />}
      {load.state === "ready" && !d && <p className="font-body text-body-sm text-on-surface-variant">{load.observed.errors[0]?.message ?? "Unknown"}</p>}
      {d && (
        <>
          <a href={d.repo.htmlUrl} target="_blank" rel="noreferrer noopener" className="font-body text-body-md text-primary">{d.repo.fullName}</a>
          <PullList pulls={d.pulls} actions={(p) => <RequestWrite projectId={projectId} repo={d.repo.fullName} pull={p} />} />
          <p className="font-label text-label-sm text-on-surface-variant">Requests go to the Approval Center. Nothing is written to GitHub until you approve and run it there.</p>
        </>
      )}
    </Card>
  );
}

/** Asks for a GitHub write on one pull request. It only creates an approval request; nothing is written here. */
function RequestWrite({ projectId, repo, pull }: { projectId: string; repo: string; pull: GitHubPull }) {
  const [mode, setMode] = useState<null | "merge" | "comment">(null);
  const [method, setMethod] = useState<"squash" | "merge" | "rebase">("squash");
  const [body, setBody] = useState("");
  const [state, setState] = useState<{ busy: boolean; error: string | null; sent: boolean }>({ busy: false, error: null, sent: false });
  const input = "px-gutter-sm py-gutter-xs rounded bg-surface-container-lowest border border-outline-variant font-body text-body-md";
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setState({ busy: true, error: null, sent: false });
    try {
      await api.requestApproval(
        projectId,
        mode === "merge"
          ? { action: "github.pr.merge", target: `github:${repo}#${pull.number}`, args: { method }, revision: pull.headSha, risk: "high", reason: `Merge #${pull.number} (${pull.title.slice(0, 200)}) with ${method}` }
          : { action: "github.pr.comment", target: `github:${repo}#${pull.number}`, args: { body }, risk: "low", reason: `Comment on #${pull.number}` },
      );
      setState({ busy: false, error: null, sent: true });
      setMode(null);
      setBody("");
    } catch (err) {
      setState({ busy: false, error: err instanceof ApiRequestError ? err.error.message : String(err), sent: false });
    }
  };
  return (
    <div className="flex flex-col gap-gutter-xs pt-gutter-xs">
      {mode === null && (
        <div className="flex flex-wrap items-center gap-gutter-xs">
          <Button onClick={() => setMode("merge")}><Icon name="merge" /> Request merge</Button>
          <Button onClick={() => setMode("comment")}><Icon name="add_comment" /> Request comment</Button>
          {state.sent && (
            <span className="font-label text-label-sm text-on-surface-variant">
              Sent to the <Link className="text-primary hover:underline" to={`/p/${encodeURIComponent(projectId)}/approvals`}>Approval Center</Link>.
            </span>
          )}
        </div>
      )}
      {mode !== null && (
        <form className="flex flex-wrap items-end gap-gutter-xs" onSubmit={(e) => void submit(e)}>
          {mode === "merge" ? (
            <label className="flex flex-col gap-gutter-xs">
              <span className="font-label text-label-sm text-on-surface-variant">Merge method (head {pull.headSha.slice(0, 7)})</span>
              <select className={input} value={method} onChange={(e) => setMethod(e.target.value as "squash" | "merge" | "rebase")}>
                <option value="squash">Squash</option>
                <option value="merge">Merge commit</option>
                <option value="rebase">Rebase</option>
              </select>
            </label>
          ) : (
            <label className="flex flex-col gap-gutter-xs grow">
              <span className="font-label text-label-sm text-on-surface-variant">Comment</span>
              <textarea className={input} rows={2} maxLength={10000} value={body} onChange={(e) => setBody(e.target.value)} />
            </label>
          )}
          <Button type="submit" variant="primary" disabled={state.busy || (mode === "comment" && !body.trim())}>{state.busy ? "Sending…" : "Send for approval"}</Button>
          <Button onClick={() => setMode(null)}>Cancel</Button>
        </form>
      )}
      {state.error && <p role="alert" className="font-body text-body-sm text-error">{state.error}</p>}
    </div>
  );
}
