import type { AgentView, ProjectAgent } from "@aicommander/contracts";
import { useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import type { RuntimeProviderView, RuntimeRegistryView } from "../api/types";
import { Kpi, KpiStrip } from "../components/Kpi";
import { AgentsChoice, buildTree, CentralLibrary, duplicateNames, FolderTree } from "../components/Team";
import { Badge, Button, Card, ErrorState, Icon, Loading, ObservedMeta, PageHeader, StateBox, type Tone } from "../components/ui";
import { relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";

const stateTone: Record<AgentView["state"]["state"], Tone> = { ready: "success", not_configured: "warning", not_connected: "neutral" };
const stateLabel: Record<AgentView["state"]["state"], string> = { ready: "Ready", not_configured: "Not configured", not_connected: "Cannot run yet" };
const roleLabel = { advisor: "Advisor", orchestrator: "Orchestrator", worker: "Worker" } as const;

const errText = (e: unknown) => (e instanceof ApiRequestError ? e.message : String(e));

/** Base path for links: project-scoped when opened inside a project. */
function useBase() {
  const { projectId } = useParams();
  return projectId ? `/p/${encodeURIComponent(projectId)}` : "";
}

function providerName(id: string, reg: RuntimeRegistryView | null) {
  return reg?.providers.find((p) => p.id === id)?.label ?? (id || "none");
}

/** Change which provider and model fill one agent. Only providers that can fill the role are offered. */
interface PickTarget {
  id: string;
  name: string;
  roleClass: AgentView["agent"]["roleClass"];
  runtime: { providerId: string; model: string | null };
}

function RuntimePicker({ target: view, reg, regError, onSaved, onCancel }: { target: PickTarget; reg: RuntimeRegistryView | null; regError: string | null; onSaved: () => void; onCancel: () => void }) {
  const choices = (reg?.providers ?? []).filter((p) => p.roles.includes(view.roleClass));
  const [providerId, setProviderId] = useState(choices.some((p) => p.id === view.runtime.providerId) ? view.runtime.providerId : (choices[0]?.id ?? ""));
  const provider: RuntimeProviderView | undefined = choices.find((p) => p.id === providerId);
  const [model, setModel] = useState<string>(view.runtime.providerId === providerId ? (view.runtime.model ?? "default") : "default");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!reg) {
    return (
      <div className="rounded-2xl bg-surface-container-lowest p-gutter-md flex flex-col gap-gutter-xs">
        <p className="font-body text-body-sm text-on-surface-variant">
          The provider registry is not connected yet{regError ? ` (${regError})` : ""}, so the runtime cannot be switched from here. Until it is, this agent uses the server's configured default.
        </p>
        <div><Button className="py-0.5" onClick={onCancel}>Close</Button></div>
      </div>
    );
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!providerId) return;
    setSaving(true);
    setError(null);
    try {
      await api.setAssignment(view.id, { providerId, model: model === "default" ? null : model });
      onSaved();
    } catch (err) {
      setError(errText(err));
    } finally {
      setSaving(false);
    }
  }

  const models = provider?.models.length ? provider.models : [{ id: "default", label: "Runtime default" }];
  return (
    <form onSubmit={save} className="rounded-2xl bg-surface-container-lowest p-gutter-md flex flex-wrap items-end gap-gutter-sm" aria-label={`Change runtime for ${view.name}`}>
      <label className="flex flex-col gap-gutter-xs min-w-0">
        <span className="font-label text-label-sm text-on-surface-variant">Company / runtime</span>
        <select value={providerId} onChange={(e) => (setProviderId(e.target.value), setModel("default"))} className="px-gutter-sm py-1.5 rounded-full bg-surface border border-outline-variant font-body text-body-sm focus-visible:ring-2 focus-visible:ring-primary">
          {choices.length === 0 && <option value="">No provider can fill this role</option>}
          {choices.map((p) => (
            <option key={p.id} value={p.id} disabled={!p.configured}>
              {p.label}{p.configured ? "" : " (not set up on this server)"}{p.health.state === "failing" ? " (failing)" : ""}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-gutter-xs min-w-0">
        <span className="font-label text-label-sm text-on-surface-variant">Model</span>
        <select value={model} onChange={(e) => setModel(e.target.value)} className="px-gutter-sm py-1.5 rounded-full bg-surface border border-outline-variant font-body text-body-sm focus-visible:ring-2 focus-visible:ring-primary">
          {models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
      </label>
      <Button type="submit" variant="primary" disabled={saving || !providerId}><Icon name="swap_horiz" /> Use this</Button>
      <Button onClick={onCancel}>Cancel</Button>
      {provider?.health.detail && <p className="w-full font-body text-body-sm text-on-surface-variant">{provider.health.detail}</p>}
      <p className="w-full font-body text-body-sm text-on-surface-variant">Takes effect on the next message; a request already running keeps the runtime it started with.</p>
      {error && <p role="alert" className="w-full font-body text-body-sm text-error">{error}</p>}
    </form>
  );
}

function AgentCard({ view, reg, regError, onChanged }: { view: AgentView; reg: RuntimeRegistryView | null; regError: string | null; onChanged: () => void }) {
  const base = useBase();
  const { projectId } = useParams();
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const a = view.agent;
  const busy = view.placements.filter((p) => p.busy).length;
  const here = projectId ? view.placements.filter((p) => p.projectId === projectId) : view.placements;
  const elsewhere = view.placements.length - here.length;

  async function remove() {
    setError(null);
    try {
      await api.deleteAgent(a.id);
      onChanged();
    } catch (e) {
      setError(errText(e));
    }
  }

  return (
    <Card as="article" className="rounded-3xl p-gutter-lg flex flex-col gap-gutter-md min-w-0">
      <header className="flex items-start gap-gutter-sm min-w-0">
        <span className="w-10 h-10 rounded-full bg-on-surface text-surface flex items-center justify-center shrink-0"><Icon name="smart_toy" /></span>
        <div className="min-w-0 flex-1">
          <h2 className="font-title text-title-md truncate">{a.name}</h2>
          <p className="font-mono text-mono-sm text-on-surface-variant">{a.id}</p>
        </div>
        <div className="flex flex-wrap gap-gutter-xs justify-end">
          <Badge tone="primary">{roleLabel[a.roleClass]}</Badge>
          <Badge tone={stateTone[view.state.state]} dot {...(view.state.detail ? { title: view.state.detail } : {})}>{busy ? "Working now" : stateLabel[view.state.state]}</Badge>
        </div>
      </header>
      {a.description && <p className="font-body text-body-sm text-on-surface-variant">{a.description}</p>}

      <div className="rounded-2xl bg-surface-container-lowest p-gutter-md flex flex-wrap items-center gap-gutter-sm min-w-0">
        <div className="min-w-0 flex-1">
          <p className="font-label text-label-sm text-on-surface-variant">Runs on</p>
          <p className="font-body text-body-md">
            {view.runtime.source === "none" ? (a.roleClass === "worker" ? "The orchestrator's model" : "Nothing assigned") : providerName(view.runtime.providerId, reg)}
            {view.runtime.source !== "none" && <span className="text-on-surface-variant"> · {view.runtime.model ?? "runtime default model"}</span>}
          </p>
          <p className="font-label text-label-sm text-on-surface-variant">
            {view.runtime.source === "assignment" ? "Chosen here" : view.runtime.source === "default" ? "Server default" : ""}
            {view.state.model ? ` · ${view.state.model}` : ""}
          </p>
          {view.state.detail && <p className="font-body text-body-sm text-on-surface-variant">{view.state.detail}</p>}
        </div>
        {!picking && <Button className="py-0.5" onClick={() => setPicking(true)}><Icon name="swap_horiz" /> Change</Button>}
      </div>
      {picking && <RuntimePicker target={{ id: a.id, name: a.name, roleClass: a.roleClass, runtime: view.runtime }} reg={reg} regError={regError} onCancel={() => setPicking(false)} onSaved={() => (setPicking(false), onChanged())} />}
      {a.roleClass === "worker" && <WorkerInstructions agent={a} onChanged={onChanged} />}

      <section className="flex flex-col gap-gutter-xs min-w-0">
        <h3 className="font-label text-label-md text-on-surface-variant">Where it works{projectId ? " in this project" : ""}</h3>
        {here.length === 0 ? (
          <p className="font-body text-body-sm text-on-surface-variant">{view.placements.length ? "Not in this project." : "Not working in any session yet."}</p>
        ) : (
          <ul className="flex flex-col gap-gutter-xs">
            {here.slice(0, 5).map((p) => (
              <li key={p.sessionId} className="rounded-2xl bg-surface-container-lowest px-gutter-md py-gutter-sm min-w-0">
                <div className="flex flex-wrap items-center gap-gutter-xs min-w-0">
                  <Link to={`/p/${encodeURIComponent(p.projectId)}/chat/${encodeURIComponent(p.sessionId)}`} className="font-body text-body-md text-primary hover:underline truncate min-w-0">
                    {projectId ? "" : `${p.projectName} / `}{p.sessionTitle}
                  </Link>
                  {p.busy && <Badge tone="primary" dot>running</Badge>}
                  <Badge tone={p.sessionStatus === "open" ? "success" : "neutral"}>{p.sessionStatus}</Badge>
                  {p.binding && <Badge tone={p.binding.state === "active" ? "success" : "neutral"} title={`native session ${p.binding.nativeSessionId}`}>{p.binding.runtime}</Badge>}
                </div>
                {p.lastMessage && (
                  <p className="font-body text-body-sm text-on-surface-variant truncate">
                    <span className="font-mono text-mono-sm">{relativeTime(p.lastMessage.at)}</span> · {p.lastMessage.preview}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
        {elsewhere > 0 && <p className="font-label text-label-sm text-on-surface-variant">Also in {elsewhere} session{elsewhere === 1 ? "" : "s"} of other projects.</p>}
      </section>

      <footer className="flex flex-wrap items-center gap-gutter-sm">
        <Link to={`${base}/agents/${encodeURIComponent(a.id)}`} className="font-label text-label-md text-primary hover:underline">Activity</Link>
        <span className="font-label text-label-sm text-on-surface-variant">{view.lastActiveAt ? `Last active ${relativeTime(view.lastActiveAt)}` : "No activity yet"}</span>
        {!a.builtIn && <Button variant="danger" className="py-0.5 ms-auto" onClick={() => void remove()}>Remove</Button>}
      </footer>
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </Card>
  );
}

/** A team member's own instructions: what the orchestrator hands it as its brief when it delegates. */
function WorkerInstructions({ agent, onChanged }: { agent: AgentView["agent"]; onChanged: () => void }) {
  const [text, setText] = useState(agent.instructions ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = text.trim() !== (agent.instructions ?? "");
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.updateAgent(agent.id, { instructions: text.trim() });
      onChanged();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="rounded-2xl bg-surface-container-lowest px-gutter-md py-gutter-sm">
      <summary className="cursor-pointer font-label text-label-md text-on-surface-variant">Instructions{agent.instructions ? "" : " (none yet: it works from its description)"}</summary>
      <form onSubmit={save} className="flex flex-col gap-gutter-sm mt-gutter-sm" aria-label={`Instructions for ${agent.name}`}>
        <textarea aria-label={`Instructions for ${agent.name}`} value={text} onChange={(e) => setText(e.target.value)} maxLength={8000} rows={5} dir="auto" className="px-gutter-md py-2 rounded-2xl bg-surface border border-outline-variant font-body text-body-sm focus-visible:ring-2 focus-visible:ring-primary" />
        <div className="flex items-center gap-gutter-sm">
          <Button type="submit" variant="primary" className="py-0.5" disabled={busy || !dirty}>Save instructions</Button>
          <span className="font-label text-label-sm text-on-surface-variant">Used from the next request.</span>
        </div>
        {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
      </form>
    </details>
  );
}

/** One agent defined in the project's own files: what it does, and the model it will use. */
function ProjectAgentCard({ agent, reg, regError, onChanged }: { agent: ProjectAgent; reg: RuntimeRegistryView | null; regError: string | null; onChanged: () => void }) {
  const { projectId = "" } = useParams();
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const r = agent.runtime;

  async function reset() {
    setError(null);
    try {
      await api.unassignRuntime(agent.roleKey);
      onChanged();
    } catch (e) {
      setError(errText(e));
    }
  }

  return (
    <Card as="article" className="rounded-3xl p-gutter-lg flex flex-col gap-gutter-sm min-w-0" aria-label={`Project agent ${agent.name}`}>
      <header className="flex items-start gap-gutter-sm min-w-0">
        <span className="w-9 h-9 rounded-full bg-primary-container text-on-primary-container flex items-center justify-center shrink-0"><Icon name="smart_toy" /></span>
        <div className="min-w-0 flex-1">
          <h3 className="font-title text-title-sm truncate">{agent.name}</h3>
          <Link to={`/p/${encodeURIComponent(projectId)}/brain/${encodeURIComponent(agent.docId)}`} className="font-mono text-mono-sm text-primary hover:underline break-all">{agent.path}</Link>
        </div>
      </header>
      <p className="font-body text-body-sm">{agent.description || <span className="text-on-surface-variant">The file does not say what it does.</span>}</p>
      {agent.tools.length > 0 && (
        <div className="flex flex-wrap gap-gutter-xs">{agent.tools.slice(0, 12).map((t) => <Badge key={t}>{t}</Badge>)}</div>
      )}
      <div className="flex flex-wrap items-center gap-gutter-xs">
        <Badge tone={agent.runnable ? "success" : "warning"} dot {...(agent.notRunnableReason ? { title: agent.notRunnableReason } : {})}>{agent.runnable ? "The orchestrator can delegate to it" : "Not runnable with this choice"}</Badge>
        {agent.uses ? <span className="font-label text-label-sm text-on-surface-variant">used {agent.uses} time{agent.uses === 1 ? "" : "s"}</span> : null}
      </div>
      {agent.notRunnableReason && <p className="font-body text-body-sm text-on-surface-variant">{agent.notRunnableReason}</p>}
      {agent.lastUsed ? (
        <p className="font-body text-body-sm text-on-surface-variant truncate">
          Last worked on{" "}
          <Link to={`/p/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(agent.lastUsed.sessionId)}`} className="text-primary hover:underline">{agent.lastUsed.sessionTitle}</Link>{" "}
          <span className="font-mono text-mono-sm">{relativeTime(agent.lastUsed.at)}</span> · {agent.lastUsed.preview}
        </p>
      ) : (
        <p className="font-body text-body-sm text-on-surface-variant">Not used in this project yet.</p>
      )}
      <div className="rounded-2xl bg-surface-container-lowest p-gutter-md flex flex-wrap items-center gap-gutter-sm min-w-0">
        <div className="min-w-0 flex-1">
          <p className="font-label text-label-sm text-on-surface-variant">Model</p>
          <p className="font-body text-body-md">
            {r.source === "assignment" ? <>{providerName(r.providerId, reg)}<span className="text-on-surface-variant"> · {r.model ?? "runtime default model"}</span></> : r.source === "file" ? r.model : "Not set (inherits)"}
          </p>
          <p className="font-label text-label-sm text-on-surface-variant">{r.source === "assignment" ? `Chosen here${agent.declaredModel ? ` · the file says ${agent.declaredModel}` : ""}` : r.source === "file" ? "From the agent file" : ""}</p>
        </div>
        {!picking && <Button className="py-0.5" onClick={() => setPicking(true)}><Icon name="swap_horiz" /> Change</Button>}
        {!picking && r.source === "assignment" && <Button className="py-0.5" onClick={() => void reset()}>Use the file's</Button>}
      </div>
      {picking && <RuntimePicker target={{ id: agent.roleKey, name: agent.name, roleClass: "worker", runtime: { providerId: r.source === "assignment" ? r.providerId : "", model: r.source === "assignment" ? r.model : null } }} reg={reg} regError={regError} onCancel={() => setPicking(false)} onSaved={() => (setPicking(false), onChanged())} />}
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </Card>
  );
}

/** Folders of an agent file inside the repo: the ones before `.claude`, then the ones under `agents/`. */
export function agentFolder(p: string): string[] {
  const parts = p.split("/").filter(Boolean);
  const ci = parts.indexOf(".claude");
  if (ci < 0) return parts.slice(0, -1);
  return [...parts.slice(0, ci), ...parts.slice(ci + 2, -1)];
}

/** Repeated names (only the first is delegated to) and copying the tree into the central library. */
function ProjectAgentTools({ projectId, agents }: { projectId: string; agents: ProjectAgent[] }) {
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const dups = duplicateNames(agents, (a) => a.subagent);
  async function copy() {
    setBusy(true);
    setNote(null);
    try {
      const r = await api.copyAgentsToCentral(projectId, { folder: folder.trim() });
      setNote(`Copied ${r.copied}, replaced ${r.replaced}${r.skipped.length ? `, skipped ${r.skipped.length}` : ""}.`);
    } catch (e) {
      setNote(errText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-col gap-gutter-xs">
      <p className="font-body text-body-sm text-on-surface-variant">{agents.length} agent{agents.length === 1 ? "" : "s"}, arranged by folder as in the repository.</p>
      {dups.size > 0 && (
        <p role="status" className="font-body text-body-sm text-on-surface-variant flex items-center gap-gutter-xs">
          <Icon name="warning" size={16} /> These names appear more than once: {[...dups].join(", ")}. The orchestrator can use only the first file of each name.
        </p>
      )}
      <div className="flex flex-wrap items-end gap-gutter-sm">
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant">Copy into the central library, under folder</span>
          <input value={folder} onChange={(e) => setFolder(e.target.value)} maxLength={120} placeholder="e.g. plusintranet" className="px-gutter-md py-1.5 rounded-full bg-surface border border-outline-variant font-mono text-mono-sm focus-visible:ring-2 focus-visible:ring-primary" />
        </label>
        <Button className="py-1" disabled={busy} onClick={() => void copy()}><Icon name="upload_file" /> {busy ? "Copying…" : "Copy to central"}</Button>
        {note && <span role="status" className="font-body text-body-sm">{note}</span>}
      </div>
    </div>
  );
}

/** The agents this project defines in its own files, from the last import. */
function ProjectAgentMap({ projectId, reg, regError }: { projectId: string; reg: RuntimeRegistryView | null; regError: string | null }) {
  const [load, reload] = useObserved((s) => api.projectAgents(projectId, s), [projectId]);
  const view = load.state === "ready" ? load.data : null;
  return (
    <section className="flex flex-col gap-gutter-sm" aria-labelledby="project-agents">
      <div className="flex flex-wrap items-baseline gap-gutter-sm">
        <h2 id="project-agents" className="font-title text-title-md">Agents in this project's files</h2>
        {view?.importedAt && <span className="font-label text-label-sm text-on-surface-variant">read from the import {relativeTime(view.importedAt)}{view.commit ? ` · ${view.commit.slice(0, 7)}` : ""}</span>}
      </div>
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="the project's agents" />}
      {view && !view.importedAt && (
        <StateBox icon="folder_open" title="Project files not imported yet" action={<Link to={`/p/${encodeURIComponent(projectId)}/brain`} className="font-label text-label-md text-primary">Import on Project Brain</Link>}>
          Commander reads the agents from the project's .claude/agents folder once it is imported.
        </StateBox>
      )}
      {view?.importedAt && view.agents.length === 0 && <StateBox icon="smart_toy" title="No agents defined">The import found no .claude/agents files in this project.</StateBox>}
      {view && view.agents.length > 0 && (
        <>
          <ProjectAgentTools projectId={projectId} agents={view.agents} />
          <FolderTree
            node={buildTree(view.agents, (a) => agentFolder(a.path))}
            render={(a) => <ProjectAgentCard key={a.roleKey} agent={a} reg={reg} regError={regError} onChanged={reload} />}
          />
          <p className="font-body text-body-sm text-on-surface-variant">
            Read-only: Commander never edits these files. The orchestrator (Claude Code) can hand work to these agents, each on the model shown, with read-only tools. A new choice applies from the next request.
          </p>
        </>
      )}
    </section>
  );
}

function AddWorker({ onAdded }: { onAdded: () => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [error, setError] = useState<string | null>(null);
  const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/^[^a-z]+/, "").slice(0, 40);

  async function add(e: FormEvent) {
    e.preventDefault();
    if (!id) return;
    setError(null);
    try {
      await api.createAgent({ id, name: name.trim(), description: description.trim(), instructions: instructions.trim() });
      setName("");
      setDescription("");
      setInstructions("");
      onAdded();
    } catch (err) {
      setError(errText(err));
    }
  }

  return (
    <Card className="rounded-3xl p-gutter-lg">
      <form onSubmit={add} className="flex flex-wrap items-end gap-gutter-sm">
        <label className="flex flex-col gap-gutter-xs min-w-40 flex-1">
          <span className="font-label text-label-sm text-on-surface-variant">Add a team member</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="e.g. Reviewer" className="px-gutter-md py-1.5 rounded-full bg-surface border border-outline-variant font-body text-body-md focus-visible:ring-2 focus-visible:ring-primary" />
        </label>
        <label className="flex flex-col gap-gutter-xs min-w-40 flex-[2]">
          <span className="font-label text-label-sm text-on-surface-variant">What it does</span>
          <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} placeholder="e.g. Reviews pull requests" className="px-gutter-md py-1.5 rounded-full bg-surface border border-outline-variant font-body text-body-md focus-visible:ring-2 focus-visible:ring-primary" />
        </label>
        <label className="flex flex-col gap-gutter-xs w-full">
          <span className="font-label text-label-sm text-on-surface-variant">How it works (its instructions, optional)</span>
          <textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} maxLength={8000} rows={3} dir="auto" placeholder="e.g. Review for bugs first, then security, then style. Quote the file and line for every finding." className="px-gutter-md py-2 rounded-2xl bg-surface border border-outline-variant font-body text-body-md focus-visible:ring-2 focus-visible:ring-primary" />
        </label>
        <Button type="submit" variant="primary" disabled={!id}><Icon name="add" /> Add</Button>
        <p className="w-full font-body text-body-sm text-on-surface-variant">
          {id ? <>Id <span className="font-mono">{id}</span>. </> : null}The orchestrator hands a team member work when a request fits what it does, in any project. It works with the orchestrator's own tools and nothing more, on a Claude Code model you can pick here.
        </p>
        {error && <p role="alert" className="w-full font-body text-body-sm text-error">{error}</p>}
      </form>
    </Card>
  );
}

export function AgentStudio() {
  const { projectId } = useParams();
  const [load, reload] = useObserved((s) => api.agents(s), []);
  const [regLoad, reloadReg] = useObserved((s) => api.runtimes(s), []);
  const reg = regLoad.state === "ready" ? (regLoad.data ?? null) : null;
  const regError = regLoad.state === "error" ? (regLoad.error.status === 404 ? "not installed on this server" : regLoad.error.message) : null;
  const team = load.state === "ready" ? (load.data ?? []) : [];
  const refresh = () => (reload(), reloadReg());

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Agent Studio" subtitle="Your team: who does what, where each one is working, and which company and model it runs on." />
      <KpiStrip>
        <Kpi label="Team members" value={load.state === "ready" ? team.length : null} icon="smart_toy" />
        <Kpi label="Ready to work" value={load.state === "ready" ? team.filter((t) => t.state.state === "ready").length : null} icon="check_circle" />
        <Kpi label="Working now" value={load.state === "ready" ? team.reduce((n, t) => n + t.placements.filter((p) => p.busy).length, 0) : null} icon="sync" />
      </KpiStrip>
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="the team" />}
      {load.state === "ready" && (
        <>
          <ObservedMeta o={load.observed} />
          {team.length === 0 ? (
            <StateBox icon="smart_toy" title="No agents" />
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-gutter-lg">
              {team.map((v) => <AgentCard key={v.agent.id} view={v} reg={reg} regError={regError} onChanged={refresh} />)}
            </div>
          )}
          {projectId && <AgentsChoice projectId={projectId} />}
          {projectId && <ProjectAgentMap projectId={projectId} reg={reg} regError={regError} />}
          <CentralLibrary />
          <AddWorker onAdded={reload} />
        </>
      )}
    </div>
  );
}

export function AgentDetail() {
  const { agentId = "" } = useParams();
  const base = useBase();
  const [team] = useObserved((s) => api.agents(s), []);
  const [load, reload] = useObserved((s) => api.agentActivity(agentId, s), [agentId]);
  const view = team.state === "ready" ? (team.data ?? []).find((t) => t.agent.id === agentId) : undefined;
  const items = load.state === "ready" ? (load.data ?? []) : [];

  return (
    <div className="max-w-4xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader
        title={view?.agent.name ?? agentId}
        subtitle={view ? `${roleLabel[view.agent.roleClass]} · ${view.runtime.source === "none" ? "no runtime" : `${view.runtime.providerId} · ${view.runtime.model ?? "default model"}`}` : undefined}
        actions={<Link to={`${base}/agents`} className="font-label text-label-md text-primary hover:underline">All agents</Link>}
      />
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="activity" />}
      {load.state === "ready" && (
        <Card className="rounded-3xl p-gutter-lg flex flex-col gap-gutter-sm">
          <ObservedMeta o={load.observed} />
          {items.length === 0 ? (
            <StateBox icon="history" title="No activity yet" />
          ) : (
            <ol className="flex flex-col gap-gutter-xs">
              {items.map((m, i) => (
                <li key={`${m.sessionId}-${m.at}-${i}`} className="rounded-2xl bg-surface-container-lowest px-gutter-md py-gutter-sm min-w-0">
                  <div className="flex flex-wrap items-center gap-gutter-xs min-w-0">
                    <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">{relativeTime(m.at)}</span>
                    <Link to={`/p/${encodeURIComponent(m.projectId)}/chat/${encodeURIComponent(m.sessionId)}`} className="font-body text-body-sm text-primary hover:underline truncate min-w-0">{m.projectName} / {m.sessionTitle}</Link>
                    <Badge>{m.kind}</Badge>
                    <Badge tone={m.state === "failed" ? "error" : m.state === "delivered" || m.state === "persisted" ? "success" : "neutral"}>{m.state}</Badge>
                    {m.to.length > 0 && <span className="font-label text-label-sm text-on-surface-variant">to {m.to.join(", ")}</span>}
                  </div>
                  <p className="font-body text-body-sm break-words">{m.text}</p>
                </li>
              ))}
            </ol>
          )}
        </Card>
      )}
    </div>
  );
}
