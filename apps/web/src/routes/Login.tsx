import { useEffect, useState, type FormEvent } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import { Button, Icon, Loading } from "../components/ui";

/**
 * Same-origin path to continue to after sign-in, or null. Accepts only a
 * single leading "/" (not "//" or "/\\", which browsers treat as another
 * origin) and no control characters.
 */
export function safeReturnPath(v: string | null | undefined): string | null {
  if (!v || v.length > 2048 || !v.startsWith("/") || v.startsWith("//") || v.startsWith("/\\")) return null;
  if (/[\x00-\x1f\x7f\\]/.test(v)) return null;
  try {
    const u = new URL(v, window.location.origin);
    if (u.origin !== window.location.origin) return null;
    // Re-check after normalisation: "/.//evil.example" resolves to the path "//evil.example",
    // which a later navigation would treat as protocol-relative (another origin).
    const out = u.pathname + u.search + u.hash;
    if (!out.startsWith("/") || out.startsWith("//") || out.startsWith("/\\")) return null;
    return out;
  } catch {
    return null;
  }
}

export function Login() {
  const { auth, login } = useAuth();
  const loc = useLocation();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // `?return=` comes from backend-served pages (e.g. the MCP consent screen at /authorize),
  // so it is followed with a full page load, not a client-side route change.
  const returnTo = safeReturnPath(new URLSearchParams(loc.search).get("return"));
  useEffect(() => {
    // Navigate with an absolute same-origin URL so nothing can reinterpret the path.
    if (auth.status === "signed-in" && returnTo) window.location.assign(new URL(returnTo, window.location.origin).href);
  }, [auth.status, returnTo]);

  if (auth.status === "signed-in") {
    if (returnTo) return <Loading label="Continuing…" />;
    const from = safeReturnPath((loc.state as { from?: string } | null)?.from);
    return <Navigate to={from ?? "/"} replace />;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(username.trim(), password);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) setError("Wrong username or password.");
      else if (err instanceof ApiRequestError && err.status === 429) setError("Too many attempts. Wait a minute and try again.");
      else if (err instanceof ApiRequestError && err.status === 0) setError("Cannot reach the control plane.");
      else setError(err instanceof Error ? err.message : "Sign-in failed.");
    } finally {
      setPassword("");
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen flex items-center justify-center p-page-margin bg-surface-container-low">
      <form onSubmit={submit} className="w-full max-w-sm rounded-lg bg-surface-container-lowest border border-outline-variant p-gutter-xl flex flex-col gap-gutter-lg" aria-labelledby="login-title">
        <div className="flex items-center gap-gutter-sm">
          <div className="w-9 h-9 rounded bg-primary text-on-primary flex items-center justify-center">
            <Icon name="terminal" size={20} />
          </div>
          <div>
            <h1 id="login-title" className="font-headline text-headline-md">AI Command Center</h1>
            <p className="font-label text-label-sm text-on-surface-variant">Self-hosted operations</p>
          </div>
        </div>
        {auth.status === "signed-out" && auth.reason && (
          <p role="status" className="font-body text-body-sm text-on-surface-variant">{auth.reason}</p>
        )}
        {auth.status === "unreachable" && (
          <p role="alert" className="rounded px-gutter-sm py-gutter-xs bg-warning-container text-on-warning-container font-body text-body-sm">
            Control plane unreachable: {auth.message}
          </p>
        )}
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md">Username</span>
          <input
            name="username"
            autoComplete="username"
            required
            maxLength={128}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className="px-gutter-sm py-2 rounded bg-surface border border-outline-variant font-body text-body-md focus:outline-none focus:border-primary"
          />
        </label>
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md">Password</span>
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            required
            maxLength={1024}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="px-gutter-sm py-2 rounded bg-surface border border-outline-variant font-body text-body-md focus:outline-none focus:border-primary"
          />
        </label>
        {error && (
          <p role="alert" className="font-body text-body-sm text-error">
            {error}
          </p>
        )}
        <Button type="submit" variant="primary" disabled={busy || !username || !password} className="py-2">
          {busy ? "Signing in…" : "Sign in"}
        </Button>
      </form>
    </main>
  );
}
