import type { RestoreDryRun, VerificationResult } from "@aicommander/contracts";
import { useState } from "react";
import { ops } from "../api/ops";
import { Field, fieldClass, KV, Panel, Stat, errText, when } from "../components/OpsKit";
import { Badge, Button, ErrorState, Icon, Loading, ObservedMeta, PageHeader, StateBox } from "../components/ui";
import { bytes, duration, relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";

export function Recovery() {
  const [status, reload] = useObserved((s) => ops.recovery(s), []);
  const [checkpoints, reloadCp] = useObserved((s) => ops.checkpoints(s), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [verification, setVerification] = useState<VerificationResult | null>(null);
  const [dryRuns, setDryRuns] = useState<Record<string, RestoreDryRun>>({});
  const [restoring, setRestoring] = useState<{ id: string; typed: string } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  async function run(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
      reload();
      reloadCp();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  const d = status.state === "ready" ? status.data : null;
  const pause = d?.writePause;
  const v = verification ?? d?.lastVerification ?? null;

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Backup, Recovery & Emergency Controls" subtitle="Stop AI writes, verify storage, back up and restore." actions={<Button onClick={() => { reload(); reloadCp(); }}><Icon name="sync" /> Refresh</Button>} />
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
      {status.state === "loading" && <Loading />}
      {status.state === "error" && <ErrorState error={status.error} onRetry={reload} what="recovery status" />}
      {d && pause && (
        <>
          <ObservedMeta o={status.observed!} />
          {d.pendingRestore && (
            <div role="status" className="rounded-md border border-warning bg-warning-container text-on-warning-container p-gutter-md flex flex-wrap items-center justify-between gap-gutter-sm">
              <span className="font-body text-body-md">
                Backup <span className="font-mono">{d.pendingRestore.backupId}</span> is staged. It replaces the current data the next time Commander starts; the current data is kept aside, not deleted.
              </span>
              <Button disabled={busy !== null} onClick={() => void run("cancel", () => ops.cancelRestore())}>Cancel restore</Button>
            </div>
          )}
          {d.lastRestoreApplied && (
            <p className="font-body text-body-sm text-on-surface-variant">
              Last restore: {d.lastRestoreApplied.backupId}, applied {when(d.lastRestoreApplied.appliedAt)}. Previous data kept at <span className="font-mono">{d.lastRestoreApplied.previousDataKeptAt}</span>.
            </p>
          )}

          <Panel title="Emergency pause" actions={<Badge tone={pause.paused ? "warning" : "success"} dot>{pause.paused ? "AI writes paused" : "running"}</Badge>}>
            {pause.paused ? (
              <p className="font-body text-body-md">
                Paused {pause.since ? relativeTime(pause.since) : ""}{pause.by ? ` by ${pause.by.displayName ?? pause.by.id}` : ""}{pause.reason ? `: ${pause.reason}` : "."}
              </p>
            ) : (
              <p className="font-body text-body-md text-on-surface-variant">Agents and services can write. Pausing refuses their writes until you resume.</p>
            )}
            <div className="grid gap-gutter-md md:grid-cols-2">
              <div>
                <p className="font-label text-label-sm text-on-surface-variant mb-gutter-xs">Stops</p>
                <ul className="list-disc ps-gutter-lg font-body text-body-sm">{pause.covers.map((c) => <li key={c}>{c}</li>)}</ul>
              </div>
              <div>
                <p className="font-label text-label-sm text-on-surface-variant mb-gutter-xs">Does not stop</p>
                <ul className="list-disc ps-gutter-lg font-body text-body-sm">{pause.doesNotCover.map((c) => <li key={c}>{c}</li>)}</ul>
              </div>
            </div>
            <div className="flex flex-wrap items-end gap-gutter-sm">
              {!pause.paused && (
                <Field label="Reason (optional)" className="flex-1 min-w-48">
                  <input className={fieldClass} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="e.g. suspicious agent activity" />
                </Field>
              )}
              {pause.paused ? (
                <Button variant="primary" disabled={busy !== null} onClick={() => void run("pause", () => ops.setWritePause(false))}><Icon name="play_arrow" /> Resume AI writes</Button>
              ) : (
                <Button variant="danger" disabled={busy !== null} onClick={() => void run("pause", async () => { await ops.setWritePause(true, reason.trim() || undefined); setReason(""); })}><Icon name="pause_circle" /> Pause all AI write actions</Button>
              )}
            </div>
          </Panel>

          <div className="grid gap-gutter-md grid-cols-2 lg:grid-cols-4">
            <Stat label="Free space" value={bytes(d.storage.freeBytes)} hint={d.storage.totalBytes ? `of ${bytes(d.storage.totalBytes)}` : undefined} />
            <Stat label="Projects / sessions" value={`${d.storage.projects} / ${d.storage.sessions}`} />
            <Stat label="Event logs" value={String(d.storage.logFiles)} hint={bytes(d.storage.logBytes)} />
            <Stat label="Backups" value={String(d.backups.length)} hint={d.backups[0] ? `last ${relativeTime(d.backups[0].createdAt)}` : "none yet"} />
          </div>

          <div className="grid gap-gutter-lg lg:grid-cols-2">
            <Panel title="File storage health" actions={<Button disabled={busy !== null} onClick={() => void run("verify", async () => setVerification(await ops.verify()))}><Icon name="verified_user" /> {busy === "verify" ? "Verifying…" : "Verify now"}</Button>}>
              <KV rows={[
                ["Data root", <span className="font-mono text-mono-sm">{d.storage.dataRoot}</span>],
                ["Filesystem", d.storage.filesystem ? `${d.storage.filesystem.type}${d.storage.filesystem.trusted ? "" : " (not trusted for durability)"}` : "Unknown"],
                ["Writer lock", d.storage.lock ? `pid ${d.storage.lock.pid} on ${d.storage.lock.hostname}, generation ${d.storage.lock.generation}, since ${when(d.storage.lock.startedAt)}` : "Unknown"],
                ["Opened", when(d.storage.openedAt)],
                ["Startup recovery", `${d.storage.startupRecovery.logsTruncated} torn tail(s), ${d.storage.startupRecovery.projectionsRebuilt} projection(s) rebuilt, ${d.storage.startupRecovery.incompleteCreates} incomplete create(s), ${d.storage.startupRecovery.tempFilesRemoved} temp file(s) removed`],
                ["Quarantine", `${d.storage.quarantinedFiles} file(s)`],
              ]} />
              {v ? (
                <div className={`rounded border p-gutter-sm ${v.ok ? "border-outline-variant" : "border-error"}`}>
                  <div className="flex flex-wrap items-center justify-between gap-gutter-xs">
                    <span className="font-title text-title-sm">Last verification {relativeTime(v.at)}</span>
                    <Badge tone={v.ok ? "success" : "error"} dot>{v.ok ? "all checks passed" : `${v.problems.length} problem(s)`}</Badge>
                  </div>
                  <p className="font-body text-body-sm text-on-surface-variant tabular-nums">{v.filesChecked} log(s), {v.recordsChecked} record(s), {bytes(v.bytesChecked)} in {duration(v.durationMs)}: line format, checksums, sequence and schema.</p>
                  {v.problems.length > 0 && (
                    <ul className="font-mono text-mono-sm text-error">{v.problems.slice(0, 20).map((p, i) => <li key={i}>{p.file}{p.line ? `:${p.line}` : ""} {p.problem}</li>)}</ul>
                  )}
                </div>
              ) : (
                <p className="font-body text-body-sm text-on-surface-variant">Not verified since this server started (the store verifies every log when it opens).</p>
              )}
            </Panel>

            <Panel title="Backups" actions={<Button variant="primary" disabled={busy !== null} onClick={() => void run("create", () => ops.createBackup())}><Icon name="backup" /> {busy === "create" ? "Backing up…" : "Create backup"}</Button>}>
              <p className="font-body text-body-sm text-on-surface-variant">
                Stored in <span className="font-mono text-mono-sm">{d.policy.root}</span>, newest {d.policy.keep} kept.{" "}
                {d.policy.intervalHours > 0 ? `Automatic every ${d.policy.intervalHours} h${d.policy.nextScheduledAt ? `, next ${when(d.policy.nextScheduledAt)}` : ""}.` : "No automatic schedule."}
              </p>
              {d.backups.length === 0 ? (
                <StateBox icon="backup" title="No backups yet">Create one now. A backup copies every event log, document, the security log and the endpoint registry with a SHA-256 per file.</StateBox>
              ) : (
                <ul className="flex flex-col gap-gutter-sm">
                  {d.backups.map((b) => {
                    const dr = dryRuns[b.id];
                    const check = dr ? { ok: dr.ok, at: dr.at, detail: dr.ok ? `${dr.projects} project(s), ${dr.sessions} session(s), ${dr.messages} message(s)` : dr.problems.join("; ") } : b.lastCheck;
                    return (
                      <li key={b.id} className="rounded border border-outline-variant p-gutter-sm flex flex-col gap-gutter-xs">
                        <div className="flex flex-wrap items-center justify-between gap-gutter-xs">
                          <span className="font-mono text-mono-md">{b.id}</span>
                          <Badge tone={b.reason === "manual" ? "primary" : "neutral"}>{b.reason}</Badge>
                        </div>
                        <p className="font-label text-label-sm text-on-surface-variant tabular-nums">
                          {when(b.createdAt)} · {b.projects} project(s), {b.sessions} session(s), {b.files} file(s), {bytes(b.totalBytes)} · by {b.createdBy.displayName ?? b.createdBy.id}
                        </p>
                        {check && <p className={`font-body text-body-sm ${check.ok ? "text-on-surface-variant" : "text-error"}`}>Dry-run {relativeTime(check.at)}: {check.ok ? "restorable" : "failed"} ({check.detail})</p>}
                        {restoring?.id === b.id ? (
                          <div className="flex flex-col gap-gutter-xs">
                            <p className="font-body text-body-sm">Restoring replaces all projects, sessions, the security log and endpoints with this backup at the next restart. Anything written after {when(b.createdAt)} moves aside (kept, not deleted). Type the backup id to confirm.</p>
                            <div className="flex flex-wrap gap-gutter-xs">
                              <input aria-label="Type the backup id" className={`${fieldClass} font-mono flex-1 min-w-48`} value={restoring.typed} onChange={(e) => setRestoring({ id: b.id, typed: e.target.value })} placeholder={b.id} />
                              <Button onClick={() => setRestoring(null)}>Cancel</Button>
                              <Button variant="danger" disabled={restoring.typed !== b.id || busy !== null} onClick={() => void run("restore", async () => {
                                const r = await ops.stageRestore(b.id, restoring.typed);
                                setDryRuns((cur) => ({ ...cur, [b.id]: r.dryRun }));
                                if (!r.pending) throw new Error(`Restore not staged: the dry-run failed (${r.dryRun.problems.join("; ")})`);
                                setRestoring(null);
                              })}>Stage restore</Button>
                            </div>
                          </div>
                        ) : deleting === b.id ? (
                          <div className="flex flex-wrap items-center gap-gutter-xs">
                            <span className="font-body text-body-sm">Delete this backup permanently?</span>
                            <Button onClick={() => setDeleting(null)}>Keep</Button>
                            <Button variant="danger" disabled={busy !== null} onClick={() => void run("delete", async () => { await ops.deleteBackup(b.id); setDeleting(null); })}>Delete</Button>
                          </div>
                        ) : (
                          <div className="flex flex-wrap gap-gutter-xs">
                            <Button className="py-0.5" disabled={busy !== null} onClick={() => void run(`dry:${b.id}`, async () => { const r = await ops.dryRun(b.id); setDryRuns((cur) => ({ ...cur, [b.id]: r })); })}>{busy === `dry:${b.id}` ? "Checking…" : "Restore dry-run"}</Button>
                            <Button className="py-0.5" disabled={busy !== null || Boolean(d.pendingRestore)} onClick={() => setRestoring({ id: b.id, typed: "" })}>Restore…</Button>
                            <Button className="py-0.5" variant="ghost" disabled={busy !== null || d.pendingRestore?.backupId === b.id} onClick={() => setDeleting(b.id)}>Delete</Button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </Panel>
          </div>
        </>
      )}

      <Panel title="Checkpoints and operations needing reconciliation">
        {checkpoints.state === "loading" && <Loading />}
        {checkpoints.state === "error" && <ErrorState error={checkpoints.error} onRetry={reloadCp} what="checkpoints" />}
        {checkpoints.state === "ready" && (
          !checkpoints.data?.length ? (
            <StateBox icon="history" title="No projects yet" />
          ) : (
            <ul className="flex flex-col gap-gutter-md">
              {checkpoints.data.map((p) => (
                <li key={p.projectId} className="flex flex-col gap-gutter-xs">
                  <span className="font-title text-title-sm">{p.projectName}</span>
                  {p.documents.length === 0 ? (
                    <p className="font-body text-body-sm text-on-surface-variant">No checkpoint documents.</p>
                  ) : (
                    <ul className="font-mono text-mono-sm">{p.documents.map((doc) => <li key={doc.name}>{doc.name} · {bytes(doc.bytes)} · {when(doc.modifiedAt)}</li>)}</ul>
                  )}
                  {p.unresolvedOperations.length > 0 ? (
                    <ul className="flex flex-col gap-0.5">
                      {p.unresolvedOperations.map((o) => (
                        <li key={o.operationId} className="flex flex-wrap items-center gap-gutter-xs font-body text-body-sm">
                          <Badge tone="warning">{o.outcome}</Badge>
                          <span className="font-mono text-mono-sm">{o.action}</span>
                          <span className="text-on-surface-variant">started {relativeTime(o.startedAt)} by {o.actor.displayName ?? o.actor.id}: effect unknown, reconcile before retrying</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="font-body text-body-sm text-on-surface-variant">No operations waiting for reconciliation.</p>
                  )}
                </li>
              ))}
            </ul>
          )
        )}
      </Panel>
    </div>
  );
}
