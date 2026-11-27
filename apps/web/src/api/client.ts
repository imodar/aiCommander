import { ApiError as ApiErrorSchema, type ApiError, type Observed } from "@aicommander/contracts";

/** A failed API call. `status` 0 means the request never got an HTTP response. */
export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly error: ApiError,
  ) {
    super(error.message);
    this.name = "ApiRequestError";
  }
  get code() {
    return this.error.code;
  }
}

let csrfToken: string | null = null;
let onUnauthorized: (() => void) | null = null;

export function setCsrfToken(token: string | null) {
  csrfToken = token;
}
export function setUnauthorizedHandler(fn: (() => void) | null) {
  onUnauthorized = fn;
}

function fallbackError(status: number, text: string): ApiError {
  if (status === 0) return { code: "unavailable", message: "Cannot reach the control plane.", retryable: true };
  if (status === 401) return { code: "unauthorized", message: "Not signed in.", retryable: false };
  if (status === 403) return { code: "forbidden", message: "Not allowed.", retryable: false };
  if (status === 404) return { code: "not_found", message: "Not found.", retryable: false };
  if (status === 429) return { code: "unavailable", message: "Too many attempts. Wait and try again.", retryable: true };
  if (status >= 500) return { code: "unavailable", message: `Server error (${status}).`, retryable: true };
  return { code: "internal", message: text.slice(0, 200) || `Unexpected response (${status}).`, retryable: false };
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
}

/**
 * Same-origin JSON request. Cookies carry the session; every non-GET sends the
 * CSRF token from /api/auth/me. Error bodies are `{error: ApiError}`.
 */
export async function request<T>(path: string, opts: RequestOptions = {}): Promise<{ status: number; data: T }> {
  if (!path.startsWith("/api/")) throw new Error("request() only accepts same-origin /api paths");
  const method = opts.method ?? "GET";
  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET" && csrfToken) headers["X-CSRF-Token"] = csrfToken;

  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    throw new ApiRequestError(0, fallbackError(0, ""));
  }

  if (res.status === 204) return { status: 204, data: undefined as T };
  const text = await res.text();
  let json: unknown = undefined;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  if (!res.ok) {
    if (res.status === 401 && onUnauthorized && !path.startsWith("/api/auth/")) onUnauthorized();
    const parsed = ApiErrorSchema.safeParse((json as { error?: unknown } | undefined)?.error);
    throw new ApiRequestError(res.status, parsed.success ? parsed.data : fallbackError(res.status, text));
  }
  if (json === undefined) throw new ApiRequestError(res.status, fallbackError(502, "Response was not JSON."));
  return { status: res.status, data: json as T };
}

export const get = <T>(path: string, signal?: AbortSignal) =>
  request<T>(path, signal ? { signal } : {}).then((r) => r.data);
export const getObserved = <T>(path: string, signal?: AbortSignal) => get<Observed<T>>(path, signal);
export const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: "POST", ...(body !== undefined ? { body } : {}) });

export const put = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: "PUT", ...(body !== undefined ? { body } : {}) });
export const del = <T>(path: string) => request<T>(path, { method: "DELETE" });

/** Encode a single path segment (ids are validated server-side; never trust them for path building). */
export const seg = (s: string) => encodeURIComponent(s);

/**
 * Public, unauthenticated same-origin metadata (OAuth/MCP discovery). Only
 * /.well-known/ paths; never sends credentials.
 */
export async function getWellKnown<T>(path: string, signal?: AbortSignal): Promise<{ status: number; data: T | null }> {
  if (!path.startsWith("/.well-known/") || path.includes("..")) throw new Error("getWellKnown() only accepts /.well-known/ paths");
  let res: Response;
  try {
    res = await fetch(path, { credentials: "omit", cache: "no-store", redirect: "error", headers: { Accept: "application/json" }, ...(signal ? { signal } : {}) });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    return { status: 0, data: null };
  }
  if (!res.ok) return { status: res.status, data: null };
  try {
    return { status: res.status, data: (await res.json()) as T };
  } catch {
    return { status: res.status, data: null };
  }
}
