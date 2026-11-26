import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, get, post, setCsrfToken, setUnauthorizedHandler } from "../src/api/client";

function mockFetch(status: number, body: unknown) {
  const fn = vi.fn(async () => new Response(body === undefined ? null : JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
  setCsrfToken(null);
  setUnauthorizedHandler(null);
});

describe("api client", () => {
  it("sends the CSRF token on writes only, same-origin, no caching", async () => {
    setCsrfToken("tok-1");
    const f = mockFetch(200, { ok: true });
    await get("/api/projects");
    await post("/api/projects", { name: "x" });
    const [, getInit] = f.mock.calls[0] as unknown as [string, RequestInit];
    const [, postInit] = f.mock.calls[1] as unknown as [string, RequestInit];
    expect((getInit.headers as Record<string, string>)["X-CSRF-Token"]).toBeUndefined();
    expect((postInit.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-1");
    expect(postInit.credentials).toBe("same-origin");
    expect(postInit.cache).toBe("no-store");
    expect(postInit.body).toBe('{"name":"x"}');
  });

  it("refuses non-/api paths so it can never be pointed at another origin", async () => {
    mockFetch(200, {});
    await expect(get("https://evil.example/api/x")).rejects.toThrow(/same-origin/);
  });

  it("parses {error: ApiError} bodies", async () => {
    mockFetch(409, { error: { code: "conflict", message: "Session archived", retryable: false } });
    const e = await get("/api/x").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiRequestError);
    expect((e as ApiRequestError).status).toBe(409);
    expect((e as ApiRequestError).code).toBe("conflict");
    expect((e as ApiRequestError).message).toBe("Session archived");
  });

  it("maps a network failure to status 0 / unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    const e = (await get("/api/x").catch((x: unknown) => x)) as ApiRequestError;
    expect(e.status).toBe(0);
    expect(e.code).toBe("unavailable");
    expect(e.error.retryable).toBe(true);
  });

  it("does not trust a malformed error body", async () => {
    mockFetch(500, { error: { code: "pwned", message: 1 } });
    const e = (await get("/api/x").catch((x: unknown) => x)) as ApiRequestError;
    expect(e.code).toBe("unavailable");
  });

  it("signals sign-out on 401 outside /api/auth", async () => {
    const h = vi.fn();
    setUnauthorizedHandler(h);
    mockFetch(401, { error: { code: "unauthorized", message: "no", retryable: false } });
    await get("/api/auth/me").catch(() => {});
    expect(h).not.toHaveBeenCalled();
    await get("/api/projects").catch(() => {});
    expect(h).toHaveBeenCalledOnce();
  });
});
