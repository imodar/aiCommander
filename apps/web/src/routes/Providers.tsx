import type { RuntimeProvider, RuntimeRegistry } from "@aicommander/contracts";
import { useState } from "react";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { Badge, Button, Card, ErrorState, Icon, Loading, ObservedMeta, PageHeader, type Tone } from "../components/ui";
import { relativeTime } from "../lib/format";
import { useObserved, useOwnerEvents } from "../lib/hooks";

const healthTone: Record<RuntimeProvider["health"]["state"], Tone> = { ok: "success", failing: "error", unknown: "neutral" };
const ROLES: Array<{ role: "advisor" | "orchestrator" | "worker"; label: string; hint: string }> = [
  { role: "advisor", label: "Advisor", hint: "Talks with you and decides what to ask the orchestrator." },
  { role: "orchestrator", label: "Orchestrator", hint: "Runs the work in the project, read-only unless approved." },
  { role: "worker", label: "Default worker", hint: "Used for delegated coding tasks when no agent overrides it." },
];

function ProviderRow({ p, onChanged }: { p: RuntimeProvider; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const test = async () => {
    setBusy(true);
    try {
      await api.testRuntime(p.id);
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  return (
    <Card as="article" className="p-gutter-md flex flex-col gap-gutter-xs">
      <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
        <h3 className="font-title text-title-sm flex items-center gap-gutter-xs">
          <Icon name={p.kind === "cli" ? "terminal" : "key"} className="text-on-surface-variant" /> {p.label}
        </h3>
        <div className="flex flex-wrap gap-gutter-xs">
          <Badge>{p.auth === "native-login" ? "your own sign-in" : "API key by reference"}</Badge>
          {p.billedSeparately && <Badge tone="warning">billed separately</Badge>}
          <Badge tone={p.configured ? "success" : "neutral"}>{p.configured ? "configured" : "not configured"}</Badge>
          <Badge tone={healthTone[p.health.state]} dot>{p.health.state}</Badge>
        </div>
      </div>
      <dl className="grid gap-gutter-xs font-body text-body-sm sm:grid-cols-[8rem_1fr]">
        {p.command && (
          <>
            <dt className="text-on-surface-variant">Command</dt>
            <dd className="font-mono text-mono-sm break-all">{p.command}{p.version ? ` (${p.version})` : ""}</dd>
          </>
        )}
        <dt className="text-on-surface-variant">Can be</dt>
        <dd className="flex flex-wrap gap-gutter-xs">{p.roles.map((r) => <Badge key={r}>{r}</Badge>)}</dd>
        <dt className="text-on-surface-variant">Health</dt>
        <dd>{p.health.detail ?? "Unknown"}{p.health.checkedAt ? `, checked ${relativeTime(p.health.checkedAt)}` : ""}</dd>
      </dl>
      <div>
        <Button disabled={busy || !p.configured} onClick={() => void test()}>
          <Icon name="sync" /> {busy ? "Testing…" : "Test connection"}
        </Button>
      </div>
    </Card>
  );
}

function RoleRow({ role, label, hint, reg, onChanged }: { role: string; label: string; hint: string; reg: RuntimeRegistry; onChanged: () => void }) {
  const current = reg.assignments[role];
  const candidates = reg.providers.filter((p) => p.configured && p.roles.includes(role === "advisor" || role === "orchestrator" ? role : "worker"));
  const [providerId, setProviderId] = useState(current?.providerId ?? "");
  const [model, setModel] = useState(current?.model ?? "default");
  const [accountId, setAccountId] = useState(current?.accountId ?? "");
  const [state, setState] = useState<{ busy: boolean; error: string | null; saved: boolean }>({ busy: false, error: null, saved: false });
  const models = reg.providers.find((p) => p.id === providerId)?.models ?? [];
  const accounts = reg.providers.find((p) => p.id === providerId)?.accounts ?? [];
  const dirty = providerId !== (current?.providerId ?? "") || (model === "default" ? null : model) !== (current?.model ?? null) || accountId !== (current?.accountId ?? "");
  const save = async () => {
    setState({ busy: true, error: null, saved: false });
    try {
      if (!providerId) await api.unassignRuntime(role);
      else await api.assignRuntime(role, providerId, model === "default" ? null : model, accountId || undefined);
      setState({ busy: false, error: null, saved: true });
      onChanged();
    } catch (e) {
      setState({ busy: false, error: e instanceof ApiRequestError ? e.error.message : String(e), saved: false });
    }
  };
  const select = "px-gutter-sm py-gutter-xs rounded bg-surface-container-lowest border border-outline-variant font-body text-body-md";
  return (
    <div className="flex flex-col gap-gutter-xs py-gutter-sm border-b border-outline-variant last:border-b-0">
      <div className="flex flex-wrap items-baseline justify-between gap-gutter-sm">
        <span className="font-title text-title-sm">{label}</span>
        <span className="font-label text-label-sm text-on-surface-variant">
          {current ? `now: ${reg.providers.find((p) => p.id === current.providerId)?.label ?? current.providerId}${current.model ? ` / ${current.model}` : ""}${current.accountId ? ` as ${reg.providers.find((p) => p.id === current.providerId)?.accounts?.find((a) => a.id === current.accountId)?.label ?? "an account"}` : ""}, set ${relativeTime(current.updatedAt)}` : "not assigned"}
        </span>
      </div>
      <p className="font-body text-body-sm text-on-surface-variant">{hint}</p>
      <div className="flex flex-wrap items-end gap-gutter-sm">
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant">Runtime</span>
          <select className={select} value={providerId} onChange={(e) => { setProviderId(e.target.value); setModel("default"); setAccountId(""); }}>
            <option value="">Not assigned</option>
            {candidates.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant">Model</span>
          <select className={select} value={model} disabled={!providerId} onChange={(e) => setModel(e.target.value)}>
            {(models.length ? models : [{ id: "default", label: "Runtime default" }]).map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
        </label>
        {accounts.length > 0 && (
          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-sm text-on-surface-variant">Account</span>
            <select className={select} value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">Machine default</option>
              {accounts.filter((a) => !a.id.startsWith("system-")).map((a) => <option key={a.id} value={a.id}>{a.label}{a.state === "ok" ? "" : ` (${a.state})`}</option>)}
            </select>
          </label>
        )}
        <Button variant="primary" disabled={!dirty || state.busy} onClick={() => void save()}>{state.busy ? "Saving…" : "Save"}</Button>
        {state.saved && !dirty && <span className="font-label text-label-sm text-on-surface-variant">Saved. Applies to the next message.</span>}
      </div>
      {candidates.length === 0 && <p className="font-label text-label-sm text-on-surface-variant">No configured runtime can fill this role yet.</p>}
      {state.error && <p role="alert" className="font-body text-body-sm text-error">{state.error}</p>}
    </div>
  );
}

export function Providers() {
  const [load, reload] = useObserved((s) => api.runtimes(s), []);
  useOwnerEvents((t) => (t === "ready" || t === "runtimes.changed") && reload());
  const reg = load.state === "ready" ? load.data : null;
  return (
    <div className="max-w-5xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Providers & Runtimes" subtitle="Which model runtimes this server can use, whether they respond, and which one fills each role. Keys stay on the server." />
      {load.state === "loading" && <Loading label="Detecting runtimes on this host…" />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="runtimes" />}
      {load.state === "ready" && reg && (
        <>
          <ObservedMeta o={load.observed} />
          <Card className="p-gutter-lg flex flex-col">
            <h2 className="font-title text-title-md flex items-center gap-gutter-xs"><Icon name="swap_horiz" /> Roles</h2>
            {ROLES.map((r) => <RoleRow key={`${r.role}:${reg.assignments[r.role]?.updatedAt ?? ""}`} {...r} reg={reg} onChanged={reload} />)}
          </Card>
          <section className="flex flex-col gap-gutter-sm">
            <h2 className="font-title text-title-md">Runtimes on this server</h2>
            <div className="grid gap-gutter-md md:grid-cols-2">
              {reg.providers.map((p) => <ProviderRow key={p.id} p={p} onChanged={reload} />)}
            </div>
            <p className="font-label text-label-sm text-on-surface-variant">
              Command-line runtimes use this machine's sign-in, or an account you add under Accounts & Keys. API runtimes and GLM need a key from Accounts & Keys or a key file in AICOMMANDER_RUNTIMES_FILE; keys are never shown here.
            </p>
          </section>
        </>
      )}
    </div>
  );
}
