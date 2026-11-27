import type { SetWorkspaceRequest, SshServer, WorkspaceTestResult, WorkspaceView } from "@aicommander/contracts";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api/endpoints";
import { Field, fieldClass, Panel, errText, when } from "../components/OpsKit";
import { ProjectGitHubCard } from "../components/ProjectGitHubCard";
import { CodeOnServer, FolderBrowser, FolderDiscovery, ProjectContainers, WhereThingsLive } from "../components/ProjectServers";
import { Badge, Button, Card, ErrorState, Icon, Loading, PageHeader } from "../components/ui";
import { useObserved } from "../lib/hooks";

/*
 * Project setup: the two halves of a project, kept apart.
 * - Steering (memory, notes, plans) lives in Commander.
 * - Code lives in the project's work location: a folder on this machine or on
 *   the project's own server. The orchestrator works there; Commander stores
 *   only the pointer. The repository says which GitHub repo the project uses.
 */

type Kind = "none" | "local" | "ssh";

export function WorkLocation({ projectId, onSaved }: { projectId: string; onSaved?: () => void }) {
  const [load, reload] = useObserved((s) => api.workspace(projectId, s), [projectId]);
  const [view, setView] = useState<WorkspaceView | null>(null);
  const [kind, setKind] = useState<Kind>("none");
  const [path, setPath] = useState("");
  const [destination, setDestination] = useState("");
  const [port, setPort] = useState("");
  const [claudePath, setClaudePath] = useState("");
  const [write, setWrite] = useState(false);
  const [commands, setCommands] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<WorkspaceTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [servers, setServers] = useState<SshServer[]>([]);
  const [browsing, setBrowsing] = useState(false);

  useEffect(() => {
    api.sshServers().then((v) => setServers(v.servers), () => setServers([]));
  }, []);
  const picked = servers.find((x) => x.destination === destination && String(x.port ?? "") === port) ?? null;
  const pickServer = (sid: string) => {
    const x = servers.find((y) => y.id === sid);
    setDestination(x?.destination ?? "");
    setPort(x?.port ? String(x.port) : "");
    setClaudePath(x?.claudePath ?? "");
    setBrowsing(false);
    changed();
  };

  const adopt = (v: WorkspaceView) => {
    setView(v);
    const w = v.workspace;
    const l = w?.location;
    setKind(l?.kind ?? "none");
    setPath(l && l.kind !== "none" ? l.path : "");
    setDestination(l?.kind === "ssh" ? l.destination : "");
    setPort(l?.kind === "ssh" && l.port ? String(l.port) : "");
    setClaudePath(l?.kind === "ssh" ? (l.claudePath ?? "") : "");
    setWrite(w?.access === "write");
    setCommands((w?.allowedCommands ?? []).join("\n"));
    setSessionId(w?.existingSession?.sessionId ?? "");
  };
  useEffect(() => {
    setView(null);
    setTest(null);
    setSaved(false);
    setError(null);
  }, [projectId]);
  useEffect(() => {
    if (load.state === "ready" && load.data && !view) adopt(load.data);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  if (load.state === "loading" || (load.state === "ready" && load.data && !view)) return <Panel title="Work location"><Loading /></Panel>;
  if (load.state === "error") return <Panel title="Work location"><ErrorState error={load.error} onRetry={reload} what="work location" /></Panel>;
  if (!view) return null;

  function changed() {
    setSaved(false);
    setTest(null);
  }
  const canWrite = view.writesEnabled && kind !== "none";

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setSaved(false);
    setTest(null);
    const access = write && canWrite ? "write" : "read";
    const body: SetWorkspaceRequest = {
      location:
        kind === "none"
          ? { kind: "none" }
          : kind === "local"
            ? { kind: "local", path: path.trim() }
            : { kind: "ssh", destination: destination.trim(), path: path.trim(), ...(port.trim() ? { port: Number(port) } : {}), ...(claudePath.trim() ? { claudePath: claudePath.trim() } : {}) },
      access,
      allowedCommands: access === "write" ? commands.split("\n").map((c) => c.trim().replace(/\s+/g, " ")).filter(Boolean) : [],
      ...(kind !== "none" && sessionId.trim() ? { existingSession: { sessionId: sessionId.trim() } } : {}),
    };
    try {
      adopt(await api.setWorkspace(projectId, body));
      setSaved(true);
      onSaved?.();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  async function runTest() {
    setTesting(true);
    setError(null);
    try {
      setTest(await api.testWorkspace(projectId));
    } catch (err) {
      setError(errText(err));
    } finally {
      setTesting(false);
    }
  }

  const option = (k: Kind, icon: "link_off" | "folder" | "dns", title: string, text: string) => (
    <label className={`press flex gap-gutter-sm items-start p-gutter-md rounded-md border cursor-pointer ${kind === k ? "border-primary bg-surface-container" : "border-outline-variant hover:bg-surface-container-low"}`}>
      <input type="radio" name="workspace-kind" className="mt-1" checked={kind === k} onChange={() => (setKind(k), changed())} />
      <span className="min-w-0">
        <span className="flex items-center gap-gutter-xs font-title text-title-sm"><Icon name={icon} size={16} /> {title}</span>
        <span className="block font-body text-body-sm text-on-surface-variant">{text}</span>
      </span>
    </label>
  );

  return (
    <Panel title="Work location" actions={<Badge tone={view.effective.source === "none" ? "warning" : view.effective.access === "write" ? "tertiary" : "success"} dot>{view.effective.source === "none" ? "Not set" : view.effective.access === "write" ? "Work mode" : "Read-only"}</Badge>}>
      <p className="font-body text-body-sm text-on-surface-variant">
        Where this project's code lives. The orchestrator works there, and saves, commits and deploys stay there. Commander keeps only this pointer.
      </p>
      <p className="font-body text-body-sm" data-testid="effective"><span className="text-on-surface-variant">Right now: </span>{view.effective.summary}</p>
      <form onSubmit={save} className="flex flex-col gap-gutter-md" aria-label="Work location">
        <div className="grid gap-gutter-sm md:grid-cols-3">
          {option("none", "link_off", "Not set", "The orchestrator uses the server's default folder, if there is one.")}
          {option("local", "folder", "Folder on this machine", "A checkout on the machine Commander runs on.")}
          {option("ssh", "dns", "The project's server", "A folder on another server, reached over SSH.")}
        </div>

        {kind === "local" && (
          <div className="enter-up flex flex-col gap-gutter-xs">
            <div className="flex items-end gap-gutter-xs">
              <Field label="Folder (absolute path)" className="flex-1"><input required dir="ltr" maxLength={1024} className={`${fieldClass} font-mono w-full`} value={path} onChange={(e) => (setPath(e.target.value), changed())} placeholder="/home/you/code/project" /></Field>
              <Button onClick={() => setBrowsing((b) => !b)} disabled={!view.localRoots.length}><Icon name="folder_open" size={16} /> Browse</Button>
            </div>
            {browsing && <FolderBrowser target={{ kind: "local" }} start={path.trim() || undefined} onPick={(p) => (setPath(p), setBrowsing(false), changed())} onClose={() => setBrowsing(false)} />}
            <p className="font-label text-label-sm text-on-surface-variant">
              {view.localRoots.length ? <>Must be inside: <span className="font-mono" dir="ltr">{view.localRoots.join(", ")}</span></> : "No folders are allowed on this server yet. Its operator sets AICOMMANDER_WORKSPACE_ROOTS."}
            </p>
          </div>
        )}
        {kind === "ssh" && (
          <div className="enter-up flex flex-col gap-gutter-sm">
            {servers.length > 0 && (
              <Field label="Server">
                <select className={fieldClass} value={picked?.id ?? ""} onChange={(e) => pickServer(e.target.value)}>
                  <option value="">Another address (type it below)</option>
                  {servers.map((x) => (
                    <option key={x.id} value={x.id}>{x.displayName} ({x.destination}{x.port ? `:${x.port}` : ""})</option>
                  ))}
                </select>
              </Field>
            )}
            {servers.length === 0 && (
              <p className="font-label text-label-sm text-on-surface-variant">Tip: add the server once on <Link className="underline" to="/infra">Servers &amp; Docker</Link>. It trusts its host key, shows the key to put on it, and then you can pick it here and browse its folders.</p>
            )}
            <div className="grid gap-gutter-sm md:grid-cols-4">
              {!picked && <Field label="Server (user@host or an ssh config name)" className="md:col-span-2"><input required dir="ltr" maxLength={300} className={`${fieldClass} font-mono`} value={destination} onChange={(e) => (setDestination(e.target.value), changed())} placeholder="deploy@app.example.com" /></Field>}
              {!picked && <Field label="Port (optional)"><input dir="ltr" inputMode="numeric" pattern="[0-9]*" maxLength={5} className={`${fieldClass} font-mono`} value={port} onChange={(e) => (setPort(e.target.value.replace(/\D/g, "")), changed())} placeholder="22" /></Field>}
              <div className="md:col-span-2 flex items-end gap-gutter-xs">
                <Field label="Folder on the server" className="flex-1"><input required dir="ltr" maxLength={1024} className={`${fieldClass} font-mono w-full`} value={path} onChange={(e) => (setPath(e.target.value), changed())} placeholder="/srv/project" /></Field>
                <Button onClick={() => setBrowsing((b) => !b)} disabled={!destination.trim()}><Icon name="folder_open" size={16} /> Browse</Button>
              </div>
            </div>
            {browsing && destination.trim() && (
              <FolderBrowser target={{ kind: "ssh", destination: destination.trim(), ...(port ? { port: Number(port) } : {}) }} start={path.trim() || undefined} allowNew onPick={(p) => (setPath(p), setBrowsing(false), changed())} onClose={() => setBrowsing(false)} />
            )}
            <div className="grid gap-gutter-sm md:grid-cols-4">
              <Field label="Path of claude there (optional)" className="md:col-span-2"><input dir="ltr" maxLength={1024} className={`${fieldClass} font-mono`} value={claudePath} onChange={(e) => (setClaudePath(e.target.value), changed())} placeholder="/home/deploy/.local/bin/claude" /></Field>
            </div>
            <p className="font-label text-label-sm text-on-surface-variant">
              Commander uses this machine's own SSH key and known_hosts. It stores no key and no password, and refuses a server it has not seen before. Claude Code must be installed and signed in on that server; it works there under that server's sign-in.
            </p>
          </div>
        )}

        {kind !== "none" && (
          <fieldset className="flex flex-col gap-gutter-sm">
            <legend className="font-label text-label-sm text-on-surface-variant mb-gutter-xs">What the orchestrator may do there</legend>
            <label className="flex items-start gap-gutter-xs font-body text-body-sm">
              <input type="radio" name="workspace-access" className="mt-1" checked={!write || !canWrite} onChange={() => (setWrite(false), changed())} />
              <span>Read only<span className="block text-on-surface-variant">It reads and searches files and answers with evidence. It cannot change anything.</span></span>
            </label>
            <label className={`flex items-start gap-gutter-xs font-body text-body-sm ${view.writesEnabled ? "" : "opacity-60"}`}>
              <input type="radio" name="workspace-access" className="mt-1" disabled={!view.writesEnabled} checked={write && canWrite} onChange={() => (setWrite(true), changed())} />
              <span>
                Work mode
                <span className="block text-on-surface-variant">
                  It may also edit files inside that folder and run only the commands you list, with the rights of the user Claude Code runs as there. Anything else is denied.
                  {!view.writesEnabled && " Switched off on this server (its operator sets AICOMMANDER_ORCHESTRATOR_WRITES=1)."}
                </span>
              </span>
            </label>
            {write && canWrite && (
              <Field label="Commands it may run, one per line (each line is a prefix, e.g. npm test)" className="enter-up">
                <textarea dir="ltr" rows={4} className={`${fieldClass} font-mono`} value={commands} onChange={(e) => (setCommands(e.target.value), changed())} placeholder={"npm test\nnpm run build\ngit status\ngit diff"} />
              </Field>
            )}
            {write && canWrite && (
              <p role="note" className="rounded-md bg-surface-container px-gutter-md py-gutter-sm font-body text-body-sm">
                <span className="font-label text-label-md">This list is a limit, not a sandbox. </span>
                Once it can edit files, a command that runs the project's own code (npm test, make, a git hook) can run anything those files say, with that user's rights. Use work mode only where Claude Code runs as a user made for this project, and list only what you would run yourself.
              </p>
            )}
            {write && canWrite && <p className="font-label text-label-sm text-on-surface-variant">The emergency stop in Backup &amp; Recovery turns every project back to read-only while it is on.</p>}
          </fieldset>
        )}

        {kind !== "none" && (
          <div className="flex flex-col gap-gutter-xs">
            <Field label="Continue an existing Claude Code session there (optional)">
              <input dir="ltr" maxLength={64} spellCheck={false} className={`${fieldClass} font-mono`} value={sessionId} onChange={(e) => (setSessionId(e.target.value.trim()), changed())} placeholder="0f3c1a2b-1111-2222-3333-444455556666" aria-describedby="existing-session-help" />
            </Field>
            <p id="existing-session-help" className="font-label text-label-sm text-on-surface-variant">
              Leave empty and Commander starts its own session in that folder. To hand it the orchestrator you already work with in a terminal, paste that session's id (type <span className="font-mono" dir="ltr">/status</span> in it to see the id). Commander then continues that conversation in this work location, with everything it already knows, so everything said in that session becomes visible to the advisor. Use a session that belongs to this project: the id is followed wherever it was started. If the session cannot be found, the request fails; a new one is never started in its place. Close it in the terminal first: two copies open at once drift apart.
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-gutter-sm">
          <Button type="submit" variant="primary" disabled={busy || (kind !== "none" && !path.trim()) || (kind === "ssh" && !destination.trim())}><Icon name="check_circle" /> Save</Button>
          <Button onClick={() => void runTest()} disabled={testing || busy || !view.workspace || view.workspace.location.kind === "none"}><Icon name="sensors" /> {testing ? "Testing…" : "Test connection"}</Button>
          {saved && <span role="status" className="enter-up font-label text-label-md text-success">Saved</span>}
          {view.workspace && <span className="font-label text-label-sm text-on-surface-variant">Last changed {when(view.workspace.updatedAt)} by {view.workspace.updatedBy}</span>}
        </div>
        {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
      </form>
      {test && (
        <ul className="enter-up flex flex-col gap-gutter-xs" aria-label="Connection test">
          {test.steps.map((s) => (
            <li key={s.name} className="flex items-start gap-gutter-xs font-body text-body-sm">
              <Icon name={s.ok ? "check_circle" : "error"} size={16} className={s.ok ? "text-success mt-0.5" : "text-error mt-0.5"} />
              <span><span className="font-label text-label-md">{s.name}: </span>{s.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export function ProjectSetup() {
  const { projectId = "" } = useParams();
  const p = `/p/${encodeURIComponent(projectId)}`;
  const [steer] = useObserved((s) => api.steering(projectId, s), [projectId]);
  const shared = steer.state === "ready" ? (steer.data?.agentContext.documents ?? 0) : null;
  const [codeKey, setCodeKey] = useState(0);
  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Project setup" subtitle="Kept apart: what steers the project lives in Commander; its code lives on its server and on GitHub." />
      <WhereThingsLive />
      <div className="flex flex-wrap gap-gutter-sm">
        <Link to={`${p}/steering`} className="press inline-flex items-center gap-gutter-xs px-gutter-md py-1.5 rounded-full bg-primary text-on-primary font-label text-label-md"><Icon name="edit" size={16} /> Open steering{shared ? ` (${shared} shared with the agents)` : ""}</Link>
        <Link to={`${p}/brain`} className="press inline-flex items-center gap-gutter-xs px-gutter-md py-1.5 rounded-full border border-outline-variant font-label text-label-md"><Icon name="menu_book" size={16} /> Project Brain</Link>
        <Link to={`${p}/agents`} className="press inline-flex items-center gap-gutter-xs px-gutter-md py-1.5 rounded-full border border-outline-variant font-label text-label-md"><Icon name="smart_toy" size={16} /> Agents</Link>
        <Link to={`${p}/ops`} className="press inline-flex items-center gap-gutter-xs px-gutter-md py-1.5 rounded-full border border-outline-variant font-label text-label-md"><Icon name="monitoring" size={16} /> Live Operations</Link>
      </div>
      <ProjectGitHubCard projectId={projectId} />
      <WorkLocation projectId={projectId} onSaved={() => setCodeKey((k) => k + 1)} />
      <CodeOnServer projectId={projectId} refreshKey={codeKey} />
      <FolderDiscovery projectId={projectId} refreshKey={codeKey} />
      <ProjectContainers projectId={projectId} />
    </div>
  );
}
