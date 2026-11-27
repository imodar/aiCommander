import type { Project, ProjectTeamView } from "@aicommander/contracts";
import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { Badge, Button, Card, Icon, PageHeader } from "../components/ui";
import { AgentsChoice } from "../components/Team";
import { ProjectGitHubCard } from "../components/ProjectGitHubCard";
import { CodeOnServer, FolderDiscovery, ProjectContainers, WhereThingsLive } from "../components/ProjectServers";
import { WorkLocation } from "./ProjectSetup";
import { slugify } from "./Projects";

/*
 * Create / import project wizard. Every step calls the real backend:
 * POST /api/projects, the GitHub choice, the work location (then a read-only scan of
 * the folder, whose agent files can be imported in one click), the agents choice,
 * containers. A local instruction folder (advanced) is imported at the end.
 * Nothing advances on a guess; a failed step stays on screen with its error.
 */

interface BrainSummary {
  documents: { id: string; path: string; kind: string; redactions: number; applicability: string }[];
  skipped: { path: string; reason: string }[];
}

type Step = "details" | "agents" | "github" | "code" | "containers" | "import" | "review" | "done";
const STEPS: { id: Step; label: string }[] = [
  { id: "details", label: "Project details" },
  { id: "github", label: "GitHub" },
  { id: "code", label: "Server & folder" },
  { id: "agents", label: "Agents" },
  { id: "containers", label: "Containers" },
  { id: "import", label: "Import instructions" },
  { id: "review", label: "Review" },
  { id: "done", label: "Open" },
];

function errText(e: unknown) {
  return e instanceof ApiRequestError ? e.message : e instanceof Error ? e.message : String(e);
}

const input =
  "px-gutter-sm py-2 rounded bg-surface border border-outline-variant font-body text-body-md focus:outline-none focus:border-primary";

export function ImportWizard() {
  const [step, setStep] = useState<Step>("details");
  const [project, setProject] = useState<Project | null>(null);
  const [brain, setBrain] = useState<BrainSummary | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const idx = STEPS.findIndex((s) => s.id === step);
  const [codeKey, setCodeKey] = useState(0);

  return (
    <div className="max-w-3xl mx-auto">
      <PageHeader title="Create or import a project" subtitle="Commander keeps the project's steering. Its code stays on its own server and on GitHub: the steps below connect them." />
      <ol className="flex flex-wrap gap-gutter-sm mb-gutter-lg" aria-label="Wizard steps">
        {STEPS.map((s, i) => (
          <li key={s.id} aria-current={s.id === step ? "step" : undefined} className={`flex items-center gap-gutter-xs font-label text-label-md ${i <= idx ? "text-on-surface" : "text-on-surface-variant"}`}>
            <span className={`w-6 h-6 rounded-full flex items-center justify-center text-label-sm ${i < idx ? "bg-primary text-on-primary" : i === idx ? "border-2 border-primary" : "border border-outline-variant"}`}>
              {i < idx ? <Icon name="check_circle" size={14} /> : i + 1}
            </span>
            {s.label}
          </li>
        ))}
      </ol>

      {step === "details" && (
        <Details
          onCreated={(p) => {
            setProject(p);
            setStep("github");
          }}
        />
      )}
      {step === "agents" && project && <AgentsStep project={project} onNext={() => setStep("containers")} />}
      {step === "github" && project && (
        <StepShell
          intro={<>Pick the GitHub account Commander uses for <strong>{project.name}</strong>, then its repository. Commander stores only this choice; the code stays on GitHub. Accounts are added on the Accounts page.</>}
          onNext={() => setStep("code")}
        >
          <ProjectGitHubCard projectId={project.id} autoEdit onSaved={() => setCodeKey((k) => k + 1)} />
        </StepShell>
      )}
      {step === "code" && project && (
        <StepShell
          intro={<>Choose where the code lives: the project's server and a folder on it (use Browse). Then get the code there with git: <strong>Clone</strong> the first time, <strong>Pull</strong> later to update. If the folder already has a project, Commander lists its agent files and you import them in one click. Commander does not copy or arrange the server's files.</>}
          onNext={() => setStep("agents")}
        >
          <WorkLocation projectId={project.id} onSaved={() => setCodeKey((k) => k + 1)} />
          <CodeOnServer projectId={project.id} refreshKey={codeKey} />
          <FolderDiscovery projectId={project.id} refreshKey={codeKey} />
        </StepShell>
      )}
      {step === "containers" && project && (
        <StepShell intro={<>Which Docker containers belong to this project? Suggestions come first, with the reason. Link a whole Compose stack or single containers; you can change this any time on Project setup.</>} onNext={() => setStep(project.sourceRefs.length > 0 ? "import" : "done")}>
          <ProjectContainers projectId={project.id} />
        </StepShell>
      )}
      {step === "import" && project && (
        <ImportStep
          project={project}
          error={importError}
          onImported={(b) => {
            setBrain(b);
            setImportError(null);
            setStep("review");
          }}
          onError={setImportError}
          onSkip={() => setStep("done")}
        />
      )}
      {step === "review" && project && brain && (
        <div className="flex flex-col gap-gutter-md">
          <Review project={project} brain={brain} onNext={() => setStep("done")} />
          {brain.documents.some((d) => d.kind === "agent") && <AgentsChoice projectId={project.id} compact />}
        </div>
      )}
      {step === "done" && project && <Done project={project} />}
    </div>
  );
}

function Details({ onCreated }: { onCreated: (p: Project) => void }) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [source, setSource] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const effectiveSlug = slugTouched ? slug : slugify(name);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const p = await api.createProject({
        name: name.trim(),
        slug: effectiveSlug,
        ...(description.trim() ? { description: description.trim() } : {}),
        sourceRefs: source.trim() ? [{ kind: "workspace", uri: source.trim(), readOnly: true }] : [],
      });
      onCreated(p);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-gutter-md">
    <Card className="p-gutter-lg flex flex-col gap-gutter-sm">
      <h2 className="font-title text-title-md">Before you start: what is kept where</h2>
      <p className="font-body text-body-sm text-on-surface-variant">Commander is where the project is steered from: it is a holding place for notes, memory and plans, not for code. The code is saved on the project's server and on GitHub.</p>
      <WhereThingsLive />
    </Card>
    <Card className="p-gutter-lg">
      <form onSubmit={submit} className="grid gap-gutter-md" aria-label="Project details">
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md">Name</span>
          <input className={input} required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md">Slug</span>
          <input className={`${input} font-mono`} required pattern="[a-z0-9](?:[a-z0-9\-]{0,62}[a-z0-9])?" value={effectiveSlug} onChange={(e) => { setSlugTouched(true); setSlug(e.target.value); }} />
        </label>
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md">Description (optional)</span>
          <textarea className={input} rows={2} maxLength={2000} value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <details className="flex flex-col gap-gutter-xs">
        <summary className="font-label text-label-md cursor-pointer">Advanced: import instructions from a folder on the Commander machine</summary>
        <label className="flex flex-col gap-gutter-xs mt-gutter-xs">
          <span className="font-label text-label-md">Folder with CLAUDE.md on this machine (optional)</span>
          <input className={`${input} font-mono`} maxLength={2048} placeholder="/srv/checkouts/my-project" value={source} onChange={(e) => setSource(e.target.value)} />
          <span className="font-body text-body-sm text-on-surface-variant">
            Only to copy instruction files (CLAUDE.md, agents) into Commander as a read-only snapshot. It must be under an allowed import root and is only read. This is not where the project's code lives: that is chosen in the next steps.
          </span>
        </label>
        </details>
        {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
        <div className="flex justify-end">
          <Button variant="primary" type="submit" disabled={busy || !name.trim() || !effectiveSlug}>
            {busy ? "Creating…" : "Create project"} <Icon name="arrow_forward" className="flip-rtl" />
          </Button>
        </div>
      </form>
    </Card>
    </div>
  );
}

/** A wizard step around existing panels, with Continue. Nothing here is required: every part can be set later on Project setup. */
function StepShell({ intro, onNext, children }: { intro: React.ReactNode; onNext: () => void; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-gutter-md">
      <Card className="p-gutter-md"><p className="font-body text-body-md">{intro}</p></Card>
      {children}
      <div className="flex justify-end gap-gutter-sm">
        <Button variant="ghost" onClick={onNext}>Skip for now</Button>
        <Button variant="primary" onClick={onNext}>Continue <Icon name="arrow_forward" className="flip-rtl" /></Button>
      </div>
    </div>
  );
}

/**
 * Which agents work on the project. When the folder's files brought agents of their own, the
 * choice is central or the project's own (never both). Otherwise with or without Commander's
 * central agents, central first when there are any.
 */
function AgentsStep({ project, onNext }: { project: Project; onNext: () => void }) {
  const [team, setTeam] = useState<ProjectTeamView | null>(null);
  const [busy, setBusy] = useState<"central" | "none" | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.team(project.id).then((r) => setTeam(r.data ?? null), () => setTeam(null));
  }, [project.id]);
  async function pick(mode: "central" | "none") {
    setBusy(mode);
    setError(null);
    try {
      await api.setAgentsMode(project.id, mode);
      onNext();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }
  const own = team?.agents.projectAgentsFound ?? 0;
  const central = team?.agents.centralAgents ?? 0;
  if (own > 0) {
    return (
      <div className="flex flex-col gap-gutter-md">
        <AgentsChoice projectId={project.id} />
        <div className="flex justify-end">
          <Button variant="primary" onClick={onNext}>Continue <Icon name="arrow_forward" className="flip-rtl" /></Button>
        </div>
      </div>
    );
  }
  return (
    <Card className="p-gutter-lg flex flex-col gap-gutter-md">
      <p className="font-body text-body-md">Should agents work on <strong>{project.name}</strong>?</p>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-gutter-sm">
        <button type="button" disabled={busy !== null} onClick={() => void pick("central")} className="press text-start rounded-2xl p-gutter-md border border-primary bg-primary-container text-on-primary-container flex flex-col gap-gutter-xs disabled:opacity-60">
          <span className="font-title text-title-sm flex items-center gap-gutter-xs">With the central agents {central > 0 && <Badge tone="primary">Recommended</Badge>}</span>
          <span className="font-body text-body-sm">
            {central > 0 ? `The ${central} agent${central === 1 ? "" : "s"} in Commander's central library (and your team members) work on this project.` : "Commander's central library has no agents yet; add them on Agent Studio and they work here."} If the project's files bring agents of their own later, you will be asked which set to use.
          </span>
        </button>
        <button type="button" disabled={busy !== null} onClick={() => void pick("none")} className="press text-start rounded-2xl p-gutter-md border border-outline-variant bg-surface hover:bg-surface-container flex flex-col gap-gutter-xs disabled:opacity-60">
          <span className="font-title text-title-sm">Without agents</span>
          <span className="font-body text-body-sm">The orchestrator works alone. You can change this any time on Agent Studio.</span>
        </button>
      </div>
      <p className="font-body text-body-sm text-on-surface-variant">Member accounts (several sign-ins splitting the work) are set on Team & tasks after the project is created.</p>
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </Card>
  );
}

function ImportStep({
  project,
  error,
  onImported,
  onError,
  onSkip,
}: {
  project: Project;
  error: string | null;
  onImported: (b: BrainSummary) => void;
  onError: (e: string) => void;
  onSkip: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const hasSource = project.sourceRefs.length > 0;

  async function run() {
    setBusy(true);
    try {
      await api.importBrain(project.id, 0);
      const idx = await api.brainIndex<BrainSummary>(project.id);
      if (!idx.data) throw new Error("Import finished but the server returned no index.");
      onImported(idx.data);
    } catch (e) {
      onError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-gutter-lg flex flex-col gap-gutter-md">
      <p className="font-body text-body-md">
        Project <strong>{project.name}</strong> was created.
      </p>
      {hasSource ? (
        <>
          <p className="font-body text-body-md">
            Import reads Markdown instructions (CLAUDE.md, AGENTS.md, rules, skills, commands) from{" "}
            <code className="font-mono text-mono-sm break-all">{project.sourceRefs[0]?.uri}</code>. Secrets found in them are redacted before storage.
          </p>
          {error && <p role="alert" className="font-body text-body-sm text-error">Import failed: {error}</p>}
          <div className="flex justify-end gap-gutter-sm">
            <Button variant="ghost" onClick={onSkip}>Skip for now</Button>
            <Button variant="primary" onClick={run} disabled={busy}>{busy ? "Importing…" : error ? "Retry import" : "Import instructions"}</Button>
          </div>
        </>
      ) : (
        <>
          <p className="font-body text-body-md text-on-surface-variant">
            No instruction folder on this machine was given, so there is nothing to import now. You can import later from Project Brain.
          </p>
          <div className="flex justify-end">
            <Button variant="primary" onClick={onSkip}>Continue <Icon name="arrow_forward" className="flip-rtl" /></Button>
          </div>
        </>
      )}
    </Card>
  );
}

function Review({ project, brain, onNext }: { project: Project; brain: BrainSummary; onNext: () => void }) {
  const redacted = brain.documents.reduce((n, d) => n + d.redactions, 0);
  return (
    <Card className="p-gutter-lg flex flex-col gap-gutter-md">
      <p className="font-body text-body-md">
        Imported {brain.documents.length} document{brain.documents.length === 1 ? "" : "s"}
        {brain.skipped.length > 0 && `, skipped ${brain.skipped.length}`}
        {redacted > 0 && `, ${redacted} secret value${redacted === 1 ? "" : "s"} redacted`}.
      </p>
      {brain.documents.length > 0 && (
        <ul className="flex flex-col gap-0.5 max-h-72 overflow-y-auto" aria-label="Imported documents">
          {brain.documents.map((d) => (
            <li key={d.id} className="flex items-center justify-between gap-gutter-sm px-gutter-sm py-1 rounded bg-surface-container-low">
              <span className="font-mono text-mono-sm truncate">{d.path}</span>
              <span className="flex gap-gutter-xs shrink-0">
                <Badge>{d.kind}</Badge>
                {d.redactions > 0 && <Badge tone="warning">{d.redactions} redacted</Badge>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {brain.skipped.length > 0 && (
        <details>
          <summary className="font-label text-label-md cursor-pointer">Skipped files</summary>
          <ul className="mt-gutter-xs flex flex-col gap-0.5">
            {brain.skipped.map((s) => (
              <li key={s.path} className="font-mono text-mono-sm text-on-surface-variant">{s.path}: {s.reason}</li>
            ))}
          </ul>
        </details>
      )}
      <div className="flex justify-end gap-gutter-sm">
        <Link to={`/p/${encodeURIComponent(project.id)}/brain`} className="press px-gutter-lg py-2 rounded-full font-label text-label-md hover:bg-surface-container">Open Project Brain</Link>
        <Button variant="primary" onClick={onNext}>Continue <Icon name="arrow_forward" className="flip-rtl" /></Button>
      </div>
    </Card>
  );
}

function Done({ project }: { project: Project }) {
  const p = `/p/${encodeURIComponent(project.id)}`;
  return (
    <Card className="p-gutter-lg flex flex-col gap-gutter-md">
      <p className="font-body text-body-md">
        <strong>{project.name}</strong> is ready. Everything chosen here can be changed on Project setup; member accounts are on Team & tasks.
      </p>
      <div className="flex flex-wrap justify-end gap-gutter-sm">
        <Link to={`${p}/instructions`} className="press px-gutter-lg py-2 rounded-full font-label text-label-md hover:bg-surface-container">Effective instructions</Link>
        <Link to={`${p}/setup`} className="press px-gutter-lg py-2 rounded-full font-label text-label-md hover:bg-surface-container">Project setup</Link>
        <Link to={`${p}/team`} className="press px-gutter-lg py-2 rounded-full font-label text-label-md hover:bg-surface-container">Team & tasks</Link>
        <Link to={`${p}/chat`} className="press px-gutter-lg py-2 rounded-full font-label text-label-md bg-primary text-on-primary">Open Command Room</Link>
      </div>
    </Card>
  );
}
