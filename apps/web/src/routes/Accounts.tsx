import type { Account, AccountKind, LoginFlow, OmniRouteFreeProvider, OmniRouteProvidersView } from "@aicommander/contracts";
import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { Badge, Button, Card, ErrorState, Icon, Loading, PageHeader, StateBox, type Tone } from "../components/ui";
import { relativeTime } from "../lib/format";
import { useObserved, useOwnerEvents } from "../lib/hooks";

const stateTone: Record<Account["status"]["state"], Tone> = { ok: "success", "signed-out": "warning", failing: "error", unknown: "neutral" };
const stateLabel: Record<Account["status"]["state"], string> = { ok: "working", "signed-out": "signed out", failing: "failing", unknown: "not checked" };
const input = "px-gutter-sm py-gutter-xs rounded bg-surface-container-lowest border border-outline-variant font-body text-body-md min-w-0";
const errText = (e: unknown) => (e instanceof ApiRequestError ? e.error.message : String(e));

const KIND_LABEL: Record<AccountKind, string> = {
  "github-token": "GitHub token",
  "claude-cli": "Claude sign-in",
  "codex-cli": "ChatGPT / Codex sign-in",
  "anthropic-api-key": "Anthropic API key",
  "openai-api-key": "OpenAI API key",
  "zai-api-key": "Z.ai (GLM) API key",
  "openrouter-api-key": "OpenRouter API key",
  "omniroute-key": "OmniRoute key (free models)",
};

/** The CLI's own sign-in, shown as the official URL and code it prints. */
function LoginPanel({ account, onDone }: { account: Account; onDone: () => void }) {
  const [flow, setFlow] = useState<LoginFlow | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const active = flow?.state === "starting" || flow?.state === "waiting";

  useEffect(() => {
    let stop = false;
    void api.loginFlow(account.id).then((f) => !stop && setFlow(f), () => {});
    return () => {
      stop = true;
    };
  }, [account.id]);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => {
      void api.loginFlow(account.id).then((f) => {
        setFlow(f);
        if (f && f.state !== "starting" && f.state !== "waiting") onDone();
      }, () => {});
    }, 1500);
    return () => clearInterval(t);
  }, [active, account.id, onDone]);

  const start = async () => {
    setError(null);
    try {
      setFlow(await api.startLogin(account.id));
    } catch (e) {
      setError(errText(e));
    }
  };
  const send = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      setFlow(await api.sendLoginCode(account.id, code));
      setCode("");
    } catch (err) {
      setError(errText(err));
    }
  };

  return (
    <div className="flex flex-col gap-gutter-xs">
      {!active && (
        <div className="flex flex-wrap gap-gutter-xs">
          <Button variant="primary" onClick={() => void start()}><Icon name="link" /> Sign in</Button>
          {flow?.state === "failed" && <span className="font-body text-body-sm text-error self-center">{flow.detail}</span>}
          {flow?.state === "succeeded" && (
            <span className="font-body text-body-sm text-on-surface-variant self-center">
              Signed in. Next: <Link className="text-primary hover:underline" to="/agents">Agent Studio</Link>, and choose this account for the advisor or the orchestrator.
            </span>
          )}
        </div>
      )}
      {active && (
        <div className="flex flex-col gap-gutter-xs rounded-md border border-outline-variant p-gutter-sm">
          {!flow.url && !flow.userCode && <Loading label="Starting the official sign-in…" />}
          {flow.url && (
            <p className="font-body text-body-sm">
              1.{" "}
              <a className="text-primary hover:underline break-all font-medium" href={flow.url} target="_blank" rel="noopener noreferrer">Open {new URL(flow.url).hostname}</a>
              {account.kind === "claude-cli" && <> and sign in with the Claude account this entry is for. Press Authorize.</>}
            </p>
          )}
          {flow.userCode && (
            <p className="font-body text-body-sm">
              2. Enter this code there: <span className="font-mono text-mono-sm bg-surface-container px-gutter-xs rounded">{flow.userCode}</span>
            </p>
          )}
          {flow.acceptsCode && (
            <form className="flex flex-wrap items-end gap-gutter-xs" onSubmit={(e) => void send(e)}>
              <label className="flex flex-col gap-gutter-xs grow">
                <span className="font-label text-label-sm text-on-surface-variant">
                  {account.kind === "claude-cli"
                    ? "2. The page then shows an Authentication Code. Copy all of it, paste it here and press Send code (within a few minutes)."
                    : "2. If the page shows a code after you sign in, paste it here"}
                </span>
                <input className={input} value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false} placeholder="Authentication Code" />
              </label>
              <Button type="submit" disabled={code.trim().length < 4}>Send code</Button>
            </form>
          )}
          <p className="font-label text-label-sm text-on-surface-variant">
            The sign-in runs in the {account.kind === "claude-cli" ? "Claude" : "Codex"} command line on the server, with its own login. Commander never sees the password or the token it saves.
          </p>
          <div>
            <Button onClick={() => void api.cancelLogin(account.id).then((r) => setFlow(r.flow))}>Cancel</Button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </div>
  );
}

function AccountRow({ a, onChanged }: { a: Account; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [secret, setSecret] = useState("");
  const isCli = a.kind === "claude-cli" || a.kind === "codex-cli";
  const act = (fn: () => Promise<unknown>) => async () => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const replace = async (e: FormEvent) => {
    e.preventDefault();
    await act(async () => {
      await api.updateAccount(a.id, { secret });
      setSecret("");
      setReplacing(false);
    })();
  };
  return (
    <Card as="article" className="p-gutter-md flex flex-col gap-gutter-xs">
      <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
        <h3 className="font-title text-title-sm flex items-center gap-gutter-xs">
          <Icon name={isCli ? "terminal" : "key"} className="text-on-surface-variant" /> {a.label}
        </h3>
        <div className="flex flex-wrap gap-gutter-xs">
          <Badge>{KIND_LABEL[a.kind]}</Badge>
          {a.profile === "system" && <Badge>this machine</Badge>}
          {a.active && <Badge tone="primary">used for GitHub views</Badge>}
          <Badge tone={stateTone[a.status.state]} dot>{stateLabel[a.status.state]}</Badge>
        </div>
      </div>
      <dl className="grid gap-gutter-xs font-body text-body-sm sm:grid-cols-[8rem_1fr]">
        {a.status.identity && (
          <>
            <dt className="text-on-surface-variant">Account</dt>
            <dd className="break-all">{a.status.identity}</dd>
          </>
        )}
        <dt className="text-on-surface-variant">Status</dt>
        <dd>{a.status.detail ?? "Unknown"}{a.status.checkedAt ? `, checked ${relativeTime(a.status.checkedAt)}` : ""}</dd>
        {a.hasSecret && (
          <>
            <dt className="text-on-surface-variant">Secret</dt>
            <dd className="flex items-center gap-gutter-xs"><Icon name="lock" size={16} /> {a.kind === "omniroute-key" ? "a private key file on the server, never shown" : "stored encrypted on the server, never shown"}</dd>
          </>
        )}
      </dl>
      {isCli && a.profile === "isolated" && a.status.state !== "ok" && <LoginPanel account={a} onDone={onChanged} />}
      {replacing && (
        <form className="flex flex-wrap items-end gap-gutter-xs" onSubmit={(e) => void replace(e)}>
          <label className="flex flex-col gap-gutter-xs grow">
            <span className="font-label text-label-sm text-on-surface-variant">New value</span>
            <input className={input} type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" spellCheck={false} />
          </label>
          <Button type="submit" variant="primary" disabled={busy || secret.trim().length < 8}>Verify and replace</Button>
          <Button onClick={() => { setReplacing(false); setSecret(""); }}>Cancel</Button>
        </form>
      )}
      <div className="flex flex-wrap gap-gutter-xs">
        <Button disabled={busy} onClick={() => void act(() => api.checkAccount(a.id))()}><Icon name="sync" /> {busy ? "Checking…" : "Check"}</Button>
        {a.kind === "github-token" && !a.active && <Button disabled={busy} onClick={() => void act(() => api.updateAccount(a.id, { active: true }))()}>Use for GitHub views</Button>}
        {a.hasSecret && a.profile !== "system" && !replacing && <Button disabled={busy} onClick={() => setReplacing(true)}><Icon name="edit" /> Replace</Button>}
        {isCli && a.profile === "isolated" && a.status.state === "ok" && <Button disabled={busy} onClick={() => void act(() => api.logoutAccount(a.id))()}><Icon name="logout" /> Sign out</Button>}
        {a.profile !== "system" && (
          <Button disabled={busy} onClick={() => window.confirm?.(`Remove “${a.label}”? Its stored secret or sign-in is deleted from the server.`) !== false && void act(() => api.removeAccount(a.id))()}>Remove</Button>
        )}
      </div>
      {a.profile === "system" && (
        <p className="font-label text-label-sm text-on-surface-variant">
          {a.kind === "omniroute-key"
            ? "Read only. The server's install and update scripts create this key and keep OmniRoute on free models."
            : `Read only. Sign this machine in or out in its own terminal (${a.kind === "claude-cli" ? "claude auth login" : "codex login"}).`}
        </p>
      )}
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </Card>
  );
}

function AddAccount({ kinds, disabled, onAdded }: { kinds: AccountKind[]; disabled: boolean; onAdded: () => void }) {
  const [kind, setKind] = useState<AccountKind>(kinds[0]!);
  const [label, setLabel] = useState("");
  const [secret, setSecret] = useState("");
  const [state, setState] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const cli = kind === "claude-cli" || kind === "codex-cli";
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setState({ busy: true, error: null });
    try {
      await api.createAccount(cli ? { kind: kind as "claude-cli" | "codex-cli", label } : { kind: kind as "github-token", label, secret });
      setLabel("");
      setSecret("");
      setState({ busy: false, error: null });
      onAdded();
    } catch (err) {
      setState({ busy: false, error: errText(err) });
    }
  };
  return (
    <form className="flex flex-col gap-gutter-xs border-t border-outline-variant pt-gutter-sm" onSubmit={(e) => void submit(e)}>
      <div className="flex flex-wrap items-end gap-gutter-sm">
        {kinds.length > 1 && (
          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-sm text-on-surface-variant">Type</span>
            <select className={input} value={kind} onChange={(e) => setKind(e.target.value as AccountKind)}>
              {kinds.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
            </select>
          </label>
        )}
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant">Name</span>
          <input className={input} value={label} onChange={(e) => setLabel(e.target.value)} placeholder={cli ? "e.g. Max (work)" : "e.g. modar-bot"} maxLength={80} />
        </label>
        {!cli && (
          <label className="flex flex-col gap-gutter-xs grow">
            <span className="font-label text-label-sm text-on-surface-variant">{KIND_LABEL[kind]}</span>
            <input className={input} type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" spellCheck={false} />
          </label>
        )}
        <Button type="submit" variant="primary" disabled={disabled || state.busy || !label.trim() || (!cli && secret.trim().length < 8)}>
          <Icon name="add" /> {state.busy ? (cli ? "Adding…" : "Verifying…") : cli ? "Add account" : "Verify and save"}
        </Button>
      </div>
      <p className="font-label text-label-sm text-on-surface-variant">
        {cli
          ? "Creates a separate sign-in profile on the server. You then sign in with the official login page."
          : kind === "github-token"
            ? "Use a fine-grained token with read-only access (Contents, Pull requests, Checks, Metadata). It is checked with GitHub before it is saved."
            : "The key is checked with the provider before it is saved."}
      </p>
      {state.error && <p role="alert" className="font-body text-body-sm text-error">{state.error}</p>}
    </form>
  );
}

const OMNI_PROVIDERS: Array<{ id: OmniRouteFreeProvider; label: string; where: string }> = [
  { id: "gemini", label: "Google AI Studio (Gemini)", where: "aistudio.google.com/apikey" },
  { id: "groq", label: "Groq", where: "console.groq.com/keys" },
  { id: "cerebras", label: "Cerebras", where: "cloud.cerebras.ai" },
  { id: "mistral", label: "Mistral (free Experiment plan)", where: "console.mistral.ai" },
  { id: "nvidia", label: "NVIDIA NIM", where: "build.nvidia.com" },
  { id: "openrouter", label: "OpenRouter (free models only)", where: "openrouter.ai/keys" },
];

/** Free provider keys for this server's OmniRoute: added here, kept by OmniRoute, never shown again. */
function OmniRouteKeys({ onChanged }: { onChanged: () => void }) {
  const [view, setView] = useState<OmniRouteProvidersView | null>(null);
  const [provider, setProvider] = useState<OmniRouteFreeProvider>("gemini");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    api.omniProviders().then(
      (v) => setView(v),
      (e) => setError(errText(e)),
    );
  useEffect(() => void load(), []);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
      await load();
      onChanged();
    }
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    void act(async () => {
      await api.addOmniKey({ provider, apiKey: key.trim() });
      setKey("");
    });
  };
  if (view && !view.installed) return null;
  const where = OMNI_PROVIDERS.find((p) => p.id === provider)?.where;
  return (
    <div className="flex flex-col gap-gutter-sm border-t border-outline-variant pt-gutter-sm">
      <h3 className="font-title text-title-sm">Free provider keys in OmniRoute</h3>
      {view && view.connections.length === 0 && <p className="font-body text-body-sm text-on-surface-variant">No provider yet: free routes have nothing to run on until you add at least one key.</p>}
      {view && view.connections.length > 0 && (
        <ul className="flex flex-col gap-gutter-xs">
          {view.connections.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-gutter-xs font-body text-body-sm">
              <span className="font-medium">{c.provider}</span>
              <Badge tone={c.active || ["ok", "success", "active"].includes(c.test) ? "success" : c.test === "error" ? "error" : "neutral"} dot>
                {c.active || ["ok", "success", "active"].includes(c.test) ? "working" : c.test === "error" ? "failing" : "not tested"}
              </Badge>
              {c.detail && <span className="text-on-surface-variant break-all">{c.detail}</span>}
              <Button disabled={busy} onClick={() => window.confirm?.(`Remove the ${c.provider} key from OmniRoute?`) !== false && void act(() => api.removeOmniKey(c.id))}>Remove</Button>
            </li>
          ))}
        </ul>
      )}
      <form className="flex flex-wrap items-end gap-gutter-xs" onSubmit={add}>
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant">Provider</span>
          <select className={input} value={provider} onChange={(e) => setProvider(e.target.value as OmniRouteFreeProvider)}>
            {OMNI_PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-gutter-xs grow">
          <span className="font-label text-label-sm text-on-surface-variant">Free API key{where ? ` (from ${where})` : ""}</span>
          <input className={input} type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} />
        </label>
        <Button type="submit" variant="primary" disabled={busy || key.trim().length < 8}>{busy ? "Adding…" : "Add to OmniRoute"}</Button>
      </form>
      <p className="font-label text-label-sm text-on-surface-variant">Use an account with no payment method on it. The key goes to OmniRoute on this server once and is never shown again.</p>
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </div>
  );
}

const SECTIONS: Array<{ title: string; icon: "merge" | "smart_toy" | "chat" | "key"; kinds: AccountKind[]; intro: string; readOnly?: true }> = [
  { title: "GitHub", icon: "merge", kinds: ["github-token"], intro: "Tokens for the read-only GitHub views (repositories, pull requests, checks). Writes go through the Approval Center." },
  { title: "Claude", icon: "smart_toy", kinds: ["claude-cli", "anthropic-api-key"], intro: "Claude Code sign-ins on your own subscriptions, or Anthropic API keys." },
  { title: "ChatGPT / Codex", icon: "chat", kinds: ["codex-cli", "openai-api-key"], intro: "Codex sign-ins with your ChatGPT account, or OpenAI API keys." },
  { title: "Z.ai (GLM)", icon: "key", kinds: ["zai-api-key"], intro: "Keys for GLM workers." },
  {
    title: "OpenRouter",
    icon: "key",
    kinds: ["openrouter-api-key"],
    intro: "Billed separately: every request is paid from your OpenRouter credits, not from a Claude or ChatGPT subscription. Claude Code runs against OpenRouter with this key, so an agent, the orchestrator or a team member can use any OpenRouter model (for example anthropic/claude-sonnet-4.5 or openai/gpt-5). Create a key at openrouter.ai/keys; setting a credit limit on it is a good idea.",
  },
  {
    title: "OmniRoute (free models)",
    icon: "key",
    kinds: ["omniroute-key"],
    readOnly: true,
    intro:
      "The OmniRoute gateway installed beside Commander on this server. It only routes to free models from providers you connect with an official API key (for example Google AI Studio, Groq, Cerebras, Mistral, NVIDIA or OpenRouter's free models); subscription sign-ins, web-cookie and keyless providers are blocked, paid models are hidden, and Commander's key stops at $0.01 a day. Add free provider keys below. Then pick \"Free models through OmniRoute\" for an agent, the orchestrator or a team member.",
  },
];

export function Accounts() {
  const [load, reload] = useObserved((s) => api.accounts(s), []);
  useOwnerEvents((t) => (t === "ready" || t === "accounts.changed") && reload());
  const view = load.state === "ready" ? load.data : null;
  return (
    <div className="max-w-5xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Accounts & Keys" subtitle="GitHub, Claude, ChatGPT and API accounts this server uses. Secrets go in once and are never shown again." />
      {load.state === "loading" && <Loading label="Reading accounts…" />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="accounts" />}
      {view && !view.storeConfigured && (
        <Card>
          <StateBox icon="lock" title="Secret store not set up" tone="warning">
            Set AICOMMANDER_SECRETS_DIR on the server to a private folder (chmod 700) outside the data folder, then restart. Until then accounts can be viewed but not added.
          </StateBox>
        </Card>
      )}
      {view &&
        SECTIONS.map((sec) => {
          const list = view.accounts.filter((a) => sec.kinds.includes(a.kind));
          return (
            <Card key={sec.title} className="p-gutter-lg flex flex-col gap-gutter-sm">
              <h2 className="font-title text-title-md flex items-center gap-gutter-xs"><Icon name={sec.icon} /> {sec.title}</h2>
              <p className="font-body text-body-sm text-on-surface-variant">{sec.intro}</p>
              {list.length === 0 && <p className="font-body text-body-sm text-on-surface-variant">{sec.readOnly ? "Not installed on this server yet: the next update.sh installs it." : "None yet."}</p>}
              <div className="grid gap-gutter-md md:grid-cols-2">
                {list.map((a) => <AccountRow key={`${a.id}:${a.updatedAt}`} a={a} onChanged={reload} />)}
              </div>
              {sec.kinds.includes("omniroute-key") && list.length > 0 && <OmniRouteKeys onChanged={reload} />}
              {!sec.readOnly && <AddAccount kinds={sec.kinds} disabled={!view.storeConfigured} onAdded={reload} />}
            </Card>
          );
        })}
    </div>
  );
}
