import type { ActorRef } from "@aicommander/contracts";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { ApiRequestError, setCsrfToken, setUnauthorizedHandler } from "../api/client";
import { api } from "../api/endpoints";

type AuthState =
  | { status: "checking" }
  | { status: "signed-out"; reason?: string }
  | { status: "unreachable"; message: string }
  | { status: "signed-in"; actor: ActorRef; expiresAt: string };

interface AuthApi {
  auth: AuthState;
  login(username: string, password: string): Promise<void>;
  logout(): Promise<void>;
  recheck(): void;
}

const Ctx = createContext<AuthApi | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [auth, setAuth] = useState<AuthState>({ status: "checking" });

  const recheck = useCallback(() => {
    api.me().then(
      (me) => {
        setCsrfToken(me.csrfToken);
        setAuth({ status: "signed-in", actor: me.actor, expiresAt: me.expiresAt });
      },
      (e: unknown) => {
        setCsrfToken(null);
        if (e instanceof ApiRequestError && e.status === 401) setAuth({ status: "signed-out" });
        else setAuth({ status: "unreachable", message: e instanceof Error ? e.message : String(e) });
      },
    );
  }, []);

  useEffect(() => {
    recheck();
    setUnauthorizedHandler(() => {
      setCsrfToken(null);
      setAuth({ status: "signed-out", reason: "Your session ended. Sign in again." });
    });
    return () => setUnauthorizedHandler(null);
  }, [recheck]);

  const login = useCallback(async (username: string, password: string) => {
    await api.login({ username, password });
    const me = await api.me();
    setCsrfToken(me.csrfToken);
    setAuth({ status: "signed-in", actor: me.actor, expiresAt: me.expiresAt });
  }, []);

  /**
   * Only shows signed-out once the server confirmed it (204) or the session is
   * already gone (401). Any other failure throws and the user stays signed in,
   * so the UI never claims a sign-out that did not happen.
   */
  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch (e) {
      if (!(e instanceof ApiRequestError && e.status === 401)) throw e;
    }
    setCsrfToken(null);
    setAuth({ status: "signed-out" });
  }, []);

  const value = useMemo(() => ({ auth, login, logout, recheck }), [auth, login, logout, recheck]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAuth outside AuthProvider");
  return v;
}

export function useActor(): ActorRef {
  const { auth } = useAuth();
  if (auth.status !== "signed-in") throw new Error("useActor requires a signed-in user");
  return auth.actor;
}
