import type { Approval } from "@aicommander/contracts";
import { useState } from "react";
import { useParams } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { Badge, Button, Card, ErrorState, Icon, Loading, ObservedMeta, PageHeader, StateBox, type Tone } from "../components/ui";
import { duration, relativeTime } from "../lib/format";
import { useNow, useObserved, useOwnerEvents } from "../lib/hooks";

const riskTone: Record<Approval["risk"], Tone> = { low: "neutral", medium: "primary", high: "warning", critical: "error" };
const stateTone: Record<Approval["state"], Tone> = {
  pending: "warning",
  approved: "success",
  rejected: "error",
  expired: "neutral",
  consumed: "primary",
  invalidated: "error",
};

function who(a: { kind: string; id: string; displayName?: string | undefined } | undefined) {
  if (!a) return "Unknown";
  return `${a.displayName ?? a.id} (${a.kind})`;
}

/** An approved GitHub action runs once, from here. The server re-reads GitHub first and refuses if the code moved. */
function RunOnGitHub({ a, projectId, onChanged }: { a: Approval; projectId: string; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "error" | "ok"; text: string } | null>(null);
  const run = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.executeApproval(projectId, a.id);
      setMsg({ tone: r.outcome === "succeeded" ? "ok" : "error", text: `${r.outcome}: ${r.detail}` });
    } catch (e) {
      setMsg({ tone: "error", text: e instanceof ApiRequestError ? e.error.message : String(e) });
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  return (
    <div className="flex flex-col gap-gutter-xs border-t border-outline-variant pt-gutter-sm">
      <div>
        <Button variant="primary" disabled={busy} onClick={() => void run()}><Icon name="send" /> {busy ? "Running on GitHub…" : "Run on GitHub now"}</Button>
      </div>
      <p className="font-label text-label-sm text-on-surface-variant">Runs once. If the pull request or branch changed since you approved, nothing is written and the approval becomes invalid.</p>
      {msg && <p role={msg.tone === "error" ? "alert" : "status"} className={`font-body text-body-sm ${msg.tone === "error" ? "text-error" : ""}`}>{msg.text}</p>}
    </div>
  );
}

function ApprovalCard({ a, projectId, onChanged }: { a: Approval; projectId: string; onChanged: () => void }) {
  const now = useNow(30_000);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const decide = async (d: "approve" | "reject") => {
    setBusy(d);
    setError(null);
    try {
      await api.decideApproval(projectId, a.id, d, a.argsHash, note.trim() || undefined);
      onChanged();
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.error.message : String(e));
      onChanged();
    } finally {
      setBusy(null);
    }
  };
  const expiresIn = Date.parse(a.expiresAt) - now;
  return (
    <Card as="article" className="p-gutter-lg flex flex-col gap-gutter-sm">
      <div className="flex flex-wrap items-start justify-between gap-gutter-sm">
        <div className="flex flex-col gap-0.5 min-w-0">
          <h3 className="font-title text-title-md break-all">
            <span className="font-mono text-mono-md">{a.action}</span> on <span className="font-mono text-mono-md">{a.target}</span>
          </h3>
          <p className="font-body text-body-md">{a.reason}</p>
        </div>
        <div className="flex gap-gutter-xs shrink-0">
          <Badge tone={riskTone[a.risk]}>risk: {a.risk}</Badge>
          <Badge tone={stateTone[a.state]} dot>{a.state}</Badge>
        </div>
      </div>
      <dl className="grid gap-gutter-xs font-body text-body-sm sm:grid-cols-[9rem_1fr]">
        <dt className="text-on-surface-variant">Requested by</dt>
        <dd>{who(a.requestedBy)}, {relativeTime(a.requestedAt, now)}</dd>
        {a.revision && (
          <>
            <dt className="text-on-surface-variant">Exact revision</dt>
            <dd className="font-mono text-mono-sm break-all">{a.revision}</dd>
          </>
        )}
        {a.environment && (
          <>
            <dt className="text-on-surface-variant">Environment</dt>
            <dd>{a.environment}</dd>
          </>
        )}
        <dt className="text-on-surface-variant">Expires</dt>
        <dd>{expiresIn > 0 ? `in ${duration(expiresIn)}` : `expired ${relativeTime(a.expiresAt, now)}`}</dd>
        <dt className="text-on-surface-variant">Arguments hash</dt>
        <dd className="font-mono text-mono-sm break-all" title="Your decision binds to exactly this content">{a.argsHash}</dd>
        {a.decidedBy && (
          <>
            <dt className="text-on-surface-variant">Decided by</dt>
            <dd>{who(a.decidedBy)}{a.decidedAt ? `, ${relativeTime(a.decidedAt, now)}` : ""}{a.decisionNote ? `: ${a.decisionNote}` : ""}</dd>
          </>
        )}
        {a.consumedBy && (
          <>
            <dt className="text-on-surface-variant">Used by</dt>
            <dd>{who(a.consumedBy)}{a.operationId ? <> as operation <span className="font-mono text-mono-sm">{a.operationId}</span></> : null}</dd>
          </>
        )}
        {a.outcome && (
          <>
            <dt className="text-on-surface-variant">Result</dt>
            <dd><Badge tone={a.outcome === "succeeded" ? "success" : a.outcome === "failed" ? "error" : "warning"} dot>{a.outcome}</Badge> {a.outcomeDetail}</dd>
          </>
        )}
        {a.invalidatedReason && (
          <>
            <dt className="text-on-surface-variant">Invalidated</dt>
            <dd>{a.invalidatedReason}</dd>
          </>
        )}
      </dl>
      <details className="font-body text-body-sm">
        <summary className="cursor-pointer text-on-surface-variant">Exact arguments</summary>
        <pre className="mt-gutter-xs p-gutter-sm rounded bg-surface-container font-mono text-mono-sm overflow-x-auto whitespace-pre-wrap break-all">{JSON.stringify(a.args, null, 2)}</pre>
      </details>
      {a.state === "approved" && a.action.startsWith("github.") && <RunOnGitHub a={a} projectId={projectId} onChanged={onChanged} />}
      {a.state === "pending" && (
        <div className="flex flex-col gap-gutter-xs border-t border-outline-variant pt-gutter-sm">
          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-sm text-on-surface-variant">Note (optional, kept with the decision)</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} className="px-gutter-sm py-gutter-xs rounded bg-surface-container-lowest border border-outline-variant font-body text-body-md" />
          </label>
          <div className="flex flex-wrap gap-gutter-sm">
            <Button variant="primary" disabled={busy !== null} onClick={() => void decide("approve")}>
              <Icon name="check_circle" /> {busy === "approve" ? "Approving…" : "Approve exactly this"}
            </Button>
            <Button variant="danger" disabled={busy !== null} onClick={() => void decide("reject")}>
              {busy === "reject" ? "Rejecting…" : "Reject"}
            </Button>
          </div>
          {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
          <p className="font-label text-label-sm text-on-surface-variant">
            An approval can be used once, by the requester, for this action, target, arguments and revision only. GitHub's own reviews and rules still apply.
          </p>
        </div>
      )}
    </Card>
  );
}

export function Approvals() {
  const { projectId = "" } = useParams();
  const [load, reload] = useObserved((s) => api.approvals(projectId, s), [projectId]);
  useOwnerEvents((t, d) => {
    if (t === "ready" || (t === "approvals.changed" && (d as { projectId?: string } | null)?.projectId === projectId)) reload();
  });
  const list = load.state === "ready" ? (load.data ?? []) : [];
  const pending = list.filter((a) => a.state === "pending");
  const decided = list.filter((a) => a.state !== "pending");
  return (
    <div className="max-w-5xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Approval Center" subtitle="Requests that need your decision before an agent may act. Each approval is scoped, expires and works once." />
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="approvals" />}
      {load.state === "ready" && (
        <>
          <ObservedMeta o={load.observed} />
          <section className="flex flex-col gap-gutter-sm">
            <h2 className="font-title text-title-md flex items-center gap-gutter-xs">
              <Icon name="pending_actions" /> Pending <Badge tone={pending.length ? "warning" : "neutral"}>{pending.length}</Badge>
            </h2>
            {pending.length === 0 ? (
              <Card><StateBox icon="verified_user" title="Nothing waiting for you">When an agent asks to do something that needs your approval, it appears here.</StateBox></Card>
            ) : (
              pending.map((a) => <ApprovalCard key={a.id} a={a} projectId={projectId} onChanged={reload} />)
            )}
          </section>
          {decided.length > 0 && (
            <section className="flex flex-col gap-gutter-sm">
              <h2 className="font-title text-title-md flex items-center gap-gutter-xs"><Icon name="history" /> Recent decisions</h2>
              {decided.slice(0, 50).map((a) => <ApprovalCard key={a.id} a={a} projectId={projectId} onChanged={reload} />)}
            </section>
          )}
        </>
      )}
    </div>
  );
}
