import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { z } from "zod";
import type { FileStore } from "@aicommander/filestore";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
  ServerError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { SCOPE_READ, SCOPE_WRITE, redirectAllowed, type OwnerIdentity, type ResolvedConfig } from "./config";
import { renderConsentPage } from "./consent";

/*
 * Single-owner OAuth 2.1 authorization server for the MCP endpoint.
 *
 * - Codes, access tokens and refresh tokens are 256-bit random strings; only their SHA-256 is kept.
 * - Client secrets are HMAC(signingKey, client_id), never stored.
 * - Clients and grants (refresh tokens) are persisted atomically under system/mcp/oauth.json before a
 *   response is sent, so an acknowledged token survives a restart. Access tokens and codes live in
 *   memory: a restart forces a refresh, which is cheap and safe.
 * - Refresh tokens rotate. Presenting an already-rotated refresh token revokes the whole grant.
 * - Every token is bound to the MCP resource URL; tokens for any other resource are refused.
 */

const STATE_PATH = ["system", "mcp", "oauth.json"];
const CODE_TTL_MS = 60_000;
const CONSENT_TTL_MS = 10 * 60_000;
const MAX_PENDING = 100;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => randomBytes(32).toString("base64url");
/**
 * Refresh tokens carry their grant ("family") id: `<grantId>.<mac>`, where the mac is
 * HMAC(signingKey, grant id, per-grant salt, rotation number). A presented token that is not the
 * current one is a replay only if this server really issued it for that grant at an earlier rotation;
 * then the whole grant is revoked, however many rotations ago. A family id with an invented suffix
 * was never issued and is just invalid, so knowing a grant id is not enough to revoke someone's grant.
 */
const MAX_REPLAY_SCAN = 20_000;
const familyOf = (refreshToken: string) => (/^([A-Za-z0-9_-]{43})\.[A-Za-z0-9_-]{43}$/.exec(refreshToken)?.[1] ?? null);
const nowSec = () => Math.floor(Date.now() / 1000);

const StoredClient = z.strictObject({
  client_id: z.string(),
  client_id_issued_at: z.number(),
  client_name: z.string().max(200).optional(),
  redirect_uris: z.array(z.string()).min(1).max(10),
  token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]),
  grant_types: z.array(z.string()).max(5),
  response_types: z.array(z.string()).max(5),
  scope: z.string().max(500).optional(),
});
type StoredClient = z.infer<typeof StoredClient>;

const Grant = z.strictObject({
  id: z.string(),
  clientId: z.string(),
  ownerId: z.string(),
  scopes: z.array(z.string()),
  resource: z.string(),
  refreshHash: z.string(),
  /** Unused since token-family tracking; accepted so older state files still load. */
  previousRefreshHashes: z.array(z.string()).max(20).optional(),
  createdAt: z.number(),
  expiresAt: z.number(),
  revokedAt: z.number().optional(),
  /** Random per grant; with the signing key it derives every refresh token the grant was given. */
  salt: z.string().optional(),
  /** Rotation number of the current refresh token. */
  generation: z.number().int().min(0).optional(),
});
type Grant = z.infer<typeof Grant>;

const OAuthState = z.strictObject({
  schemaVersion: z.literal(1),
  clients: z.array(StoredClient),
  grants: z.array(Grant),
});
type OAuthState = z.infer<typeof OAuthState>;

interface CodeRecord {
  clientId: string;
  ownerId: string;
  scopes: string[];
  resource: string;
  redirectUri: string;
  codeChallenge: string;
  expiresAtMs: number;
}
interface AccessRecord {
  clientId: string;
  ownerId: string;
  scopes: string[];
  resource: string;
  grantId: string;
  expiresAt: number;
}
interface PendingConsent {
  client: StoredClient;
  params: AuthorizationParams;
  scopes: string[];
  owner: OwnerIdentity;
  csrfHash: string;
  expiresAtMs: number;
}

function sameUrl(a: string, b: string): boolean {
  const norm = (s: string) => {
    const u = new URL(s);
    u.hash = "";
    return u.href.replace(/\/$/, "");
  };
  try {
    return norm(a) === norm(b);
  } catch {
    return false;
  }
}

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

export class CommanderOAuthProvider implements OAuthServerProvider {
  private state: OAuthState = { schemaVersion: 1, clients: [], grants: [] };
  private readonly codes = new Map<string, CodeRecord>();
  private readonly access = new Map<string, AccessRecord>();
  private readonly pending = new Map<string, PendingConsent>();
  /** Serializes state mutations so persisted snapshots are never interleaved. */
  private chain: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly files: FileStore,
    private readonly cfg: ResolvedConfig,
  ) {}

  static async open(files: FileStore, cfg: ResolvedConfig): Promise<CommanderOAuthProvider> {
    const p = new CommanderOAuthProvider(files, cfg);
    const loaded = await files.readJson(STATE_PATH, OAuthState);
    if (loaded) p.state = loaded;
    // Grants whose refresh tokens cannot be proven issued (no family id, or no salt) cannot be checked
    // for replay. Revoke them once so the client re-authorizes instead of showing as connected.
    const unverifiable = (g: Grant) => !g.revokedAt && (g.previousRefreshHashes !== undefined || g.salt === undefined || g.generation === undefined);
    if (p.state.grants.some(unverifiable)) {
      await p.mutate((s) => {
        for (const g of s.grants) if (unverifiable(g)) g.revokedAt = nowSec();
      });
    }
    return p;
  }

  private mutate<T>(fn: (s: OAuthState) => T): Promise<T> {
    const run = this.chain.then(async () => {
      const draft: OAuthState = structuredClone(this.state);
      const result = fn(draft);
      if (JSON.stringify(draft) !== JSON.stringify(this.state)) {
        await this.files.writeJson(STATE_PATH, OAuthState, draft); // durable before acknowledging
        this.state = draft;
      }
      return result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private refreshTokenAt(grantId: string, salt: string, generation: number): string {
    return `${grantId}.${createHmac("sha256", this.cfg.signingKey).update(`mcp-refresh:${grantId}:${salt}:${generation}`).digest("base64url")}`;
  }

  /** True when this server issued `presented` to grant `g` at an earlier rotation (a replay, not a forgery). */
  private wasIssuedEarlier(g: Grant, presented: string): boolean {
    if (g.salt === undefined || g.generation === undefined) return false;
    const want = Buffer.from(presented);
    for (let gen = g.generation - 1; gen >= Math.max(0, g.generation - MAX_REPLAY_SCAN); gen--) {
      const t = Buffer.from(this.refreshTokenAt(g.id, g.salt, gen));
      if (t.length === want.length && timingSafeEqual(t, want)) return true;
    }
    return false;
  }

  private clientSecret(clientId: string): string {
    return createHmac("sha256", this.cfg.signingKey).update(`mcp-client-secret:${clientId}`).digest("base64url");
  }

  private toClientInfo(c: StoredClient): OAuthClientInformationFull {
    const info: OAuthClientInformationFull = { ...c };
    if (c.token_endpoint_auth_method !== "none") {
      info.client_secret = this.clientSecret(c.client_id);
      info.client_secret_expires_at = 0;
    }
    return info;
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId: string) => {
        const c = this.state.clients.find((x) => x.client_id === clientId);
        return c ? this.toClientInfo(c) : undefined;
      },
      registerClient: async (client) => {
        const info = client as OAuthClientInformationFull;
        for (const uri of info.redirect_uris) {
          if (!redirectAllowed(String(uri), this.cfg.allowedRedirectUris)) {
            throw new InvalidClientMetadataError("redirect_uri is not on this server's allowlist");
          }
        }
        const method = info.token_endpoint_auth_method ?? "client_secret_post";
        if (method !== "none" && method !== "client_secret_post") {
          throw new InvalidClientMetadataError("unsupported token_endpoint_auth_method");
        }
        const stored: StoredClient = {
          client_id: info.client_id,
          client_id_issued_at: info.client_id_issued_at ?? nowSec(),
          client_name: info.client_name?.slice(0, 200),
          redirect_uris: info.redirect_uris.map(String),
          token_endpoint_auth_method: method,
          grant_types: (info.grant_types ?? ["authorization_code", "refresh_token"]).slice(0, 5),
          response_types: (info.response_types ?? ["code"]).slice(0, 5),
          scope: info.scope?.slice(0, 500),
        };
        await this.mutate((s) => {
          if (s.clients.length >= this.cfg.maxClients) {
            // Registration is open (DCR), so reclaim slots from clients that never completed a grant within an hour.
            const live = new Set(s.grants.filter((g) => !g.revokedAt && g.expiresAt > nowSec()).map((g) => g.clientId));
            s.clients = s.clients.filter((c) => live.has(c.client_id) || c.client_id_issued_at > nowSec() - 3600);
          }
          if (s.clients.length >= this.cfg.maxClients) throw new InvalidClientMetadataError("client registration limit reached");
          s.clients.push(stored);
        });
        this.cfg.audit({ at: new Date().toISOString(), type: "oauth.client_registered", clientId: stored.client_id, outcome: "allow", ...(stored.client_name ? { detail: stored.client_name } : {}) });
        return this.toClientInfo(stored);
      },
    };
  }

  /** Scopes we will grant: ours only. Unknown scopes (ChatGPT asks for openid/email/profile) are ignored. */
  private grantableScopes(requested: string[] | undefined): string[] {
    const req = new Set(requested ?? []);
    const out = [SCOPE_READ];
    if (req.has(SCOPE_WRITE) && this.cfg.enableWriteTools) out.push(SCOPE_WRITE);
    return out;
  }

  private resolveResource(resource: URL | undefined): string {
    const ours = this.cfg.mcpUrl.href;
    if (!resource) return ours;
    if (sameUrl(resource.href, ours) || sameUrl(resource.href, this.cfg.publicBaseUrl.href)) return ours;
    throw new InvalidTargetError("resource is not served by this authorization server");
  }

  // ---- authorization + consent ---------------------------------------------

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const req = res.req as Request;
    this.resolveResource(params.resource);
    const stored = this.state.clients.find((c) => c.client_id === client.client_id);
    if (!stored) throw new InvalidRequestError("unknown client");
    const owner = await this.cfg.ownerAuth(req);
    if (!owner) {
      const returnTo = new URL(req.originalUrl, this.cfg.publicBaseUrl);
      // Same-origin path + query only, so the login page can validate it without knowing our host.
      if (returnTo.origin !== this.cfg.publicBaseUrl.origin) throw new InvalidRequestError("bad return path");
      res.redirect(302, this.cfg.loginUrl(returnTo.pathname + returnTo.search));
      return;
    }
    this.sweep();
    if (this.pending.size >= MAX_PENDING) throw new ServerError("too many pending authorizations");
    const consentId = token();
    const csrf = token();
    const scopes = this.grantableScopes(params.scopes);
    this.pending.set(sha256(consentId), {
      client: stored,
      params,
      scopes,
      owner,
      csrfHash: sha256(csrf),
      expiresAtMs: Date.now() + CONSENT_TTL_MS,
    });
    const redirectOrigin = new URL(params.redirectUri).origin;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Frame-Options", "DENY");
    // same-origin, not no-referrer: with no-referrer the browser posts the consent form with `Origin: null`.
    // Nothing is sent to other origins either way.
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${redirectOrigin}; frame-ancestors 'none'; base-uri 'none'`,
    );
    res.type("html").send(
      renderConsentPage({
        action: new URL("/oauth/consent", this.cfg.publicBaseUrl).pathname,
        consentId,
        csrf,
        clientName: stored.client_name ?? "Unnamed client",
        clientId: stored.client_id,
        redirectHost: new URL(params.redirectUri).host,
        scopes,
        ownerName: owner.displayName ?? owner.id,
        writeAvailable: this.cfg.enableWriteTools,
      }),
    );
  }

  /** POST /oauth/consent */
  async handleConsent(req: Request, res: Response): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const consentId = typeof body.consent_id === "string" ? body.consent_id : "";
    const csrf = typeof body.csrf === "string" ? body.csrf : "";
    const decision = body.decision === "approve" ? "approve" : "deny";
    this.sweep();
    const key = sha256(consentId);
    const p = this.pending.get(key);
    if (!p || p.expiresAtMs < Date.now()) {
      res.status(400).type("text").send("This authorization request has expired. Start again from your client.");
      return;
    }
    const owner = await this.cfg.ownerAuth(req);
    if (!owner || owner.id !== p.owner.id || !safeEqualHex(sha256(csrf), p.csrfHash)) {
      res.status(403).type("text").send("Authorization could not be verified.");
      return;
    }
    // ownerAuth was awaited: another request may have consumed this consent meanwhile. Re-check and
    // consume synchronously (no await in between) so one approval yields at most one code.
    if (this.pending.get(key) !== p) {
      res.status(400).type("text").send("This authorization request was already used. Start again from your client.");
      return;
    }
    this.pending.delete(key);
    const target = new URL(p.params.redirectUri);
    if (p.params.state !== undefined) target.searchParams.set("state", p.params.state);
    target.searchParams.set("iss", this.cfg.publicBaseUrl.href); // RFC 9207
    const auditBase = { at: new Date().toISOString(), clientId: p.client.client_id, ownerId: owner.id, scopes: p.scopes };
    if (decision !== "approve") {
      target.searchParams.set("error", "access_denied");
      this.cfg.audit({ ...auditBase, type: "oauth.consent_denied", outcome: "deny" });
      res.redirect(302, target.href);
      return;
    }
    const code = token();
    this.codes.set(sha256(code), {
      clientId: p.client.client_id,
      ownerId: owner.id,
      scopes: p.scopes,
      resource: this.resolveResource(p.params.resource),
      redirectUri: p.params.redirectUri,
      codeChallenge: p.params.codeChallenge,
      expiresAtMs: Date.now() + CODE_TTL_MS,
    });
    target.searchParams.set("code", code);
    this.cfg.audit({ ...auditBase, type: "oauth.consent_granted", outcome: "allow" });
    res.redirect(302, target.href);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expiresAtMs < now) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.expiresAtMs < now) this.codes.delete(k);
    for (const [k, v] of this.access) if (v.expiresAt < nowSec()) this.access.delete(k);
  }

  // ---- token endpoint -------------------------------------------------------

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const rec = this.codes.get(sha256(authorizationCode));
    if (!rec || rec.clientId !== client.client_id || rec.expiresAtMs < Date.now()) throw new InvalidGrantError("invalid authorization code");
    return rec.codeChallenge;
  }

  private issueAccess(grant: Grant): { accessToken: string; expiresIn: number } {
    const accessToken = token();
    const expiresIn = this.cfg.accessTokenTtlSec;
    this.access.set(sha256(accessToken), {
      clientId: grant.clientId,
      ownerId: grant.ownerId,
      scopes: grant.scopes,
      resource: grant.resource,
      grantId: grant.id,
      expiresAt: nowSec() + expiresIn,
    });
    return { accessToken, expiresIn };
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const key = sha256(authorizationCode);
    const rec = this.codes.get(key);
    this.codes.delete(key); // single use, even on failure
    if (!rec || rec.clientId !== client.client_id || rec.expiresAtMs < Date.now()) throw new InvalidGrantError("invalid authorization code");
    if (redirectUri !== undefined && redirectUri !== rec.redirectUri) throw new InvalidGrantError("redirect_uri mismatch");
    if (resource && this.resolveResource(resource) !== rec.resource) throw new InvalidTargetError("resource mismatch");
    const grantId = token();
    const salt = token();
    const refreshToken = this.refreshTokenAt(grantId, salt, 0);
    const grant: Grant = {
      id: grantId,
      clientId: rec.clientId,
      ownerId: rec.ownerId,
      scopes: rec.scopes,
      resource: rec.resource,
      refreshHash: sha256(refreshToken),
      createdAt: nowSec(),
      expiresAt: nowSec() + this.cfg.refreshTokenTtlSec,
      salt,
      generation: 0,
    };
    await this.mutate((s) => {
      s.grants = s.grants.filter((g) => !g.revokedAt && g.expiresAt > nowSec());
      s.grants.push(grant);
    });
    const { accessToken, expiresIn } = this.issueAccess(grant);
    this.cfg.audit({ at: new Date().toISOString(), type: "oauth.token_issued", clientId: grant.clientId, ownerId: grant.ownerId, scopes: grant.scopes, outcome: "allow" });
    return { access_token: accessToken, token_type: "Bearer", expires_in: expiresIn, refresh_token: refreshToken, scope: grant.scopes.join(" ") };
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const h = sha256(refreshToken);
    const family = familyOf(refreshToken);
    let nextRefresh = "";
    // Lookup, replay detection and rotation all run inside one serialized mutation, so two concurrent
    // requests with the same refresh token cannot both see it as current. A replay revokes the grant
    // durably before the error is returned.
    const outcome = await this.mutate((s): { kind: "ok"; grant: Grant } | { kind: "reuse"; grant: Grant } | { kind: "invalid" } | { kind: "target" } => {
      const g = s.grants.find((x) => x.refreshHash === h);
      if (!g) {
        // Only a token this server issued to this same client counts as a replay. Another client's
        // family id with an invented suffix is simply invalid and revokes nothing.
        const stolen = family ? s.grants.find((x) => x.id === family && x.clientId === client.client_id) : undefined;
        if (stolen && !stolen.revokedAt && this.wasIssuedEarlier(stolen, refreshToken)) {
          stolen.revokedAt = nowSec();
          return { kind: "reuse", grant: { ...stolen } };
        }
        return { kind: "invalid" };
      }
      if (g.clientId !== client.client_id || g.revokedAt || g.expiresAt < nowSec()) return { kind: "invalid" };
      if (resource) {
        try {
          if (this.resolveResource(resource) !== g.resource) return { kind: "target" };
        } catch {
          return { kind: "target" };
        }
      }
      // A refresh may narrow scopes, never widen them. Unknown scopes are ignored.
      const narrowed = scopes && scopes.length ? g.scopes.filter((x) => scopes.includes(x)) : g.scopes;
      if (!family || g.id !== family) return { kind: "invalid" };
      if (g.salt === undefined || g.generation === undefined) return { kind: "invalid" };
      delete g.previousRefreshHashes;
      g.generation += 1;
      nextRefresh = this.refreshTokenAt(g.id, g.salt, g.generation);
      g.refreshHash = sha256(nextRefresh);
      g.scopes = narrowed.length ? narrowed : [SCOPE_READ];
      return { kind: "ok", grant: { ...g } };
    });
    if (outcome.kind === "reuse") {
      for (const [k, v] of this.access) if (v.grantId === outcome.grant.id) this.access.delete(k);
      this.cfg.audit({ at: new Date().toISOString(), type: "oauth.refresh_reuse_detected", clientId: outcome.grant.clientId, ownerId: outcome.grant.ownerId, outcome: "deny" });
      throw new InvalidGrantError("invalid refresh token");
    }
    if (outcome.kind === "invalid") throw new InvalidGrantError("invalid refresh token");
    if (outcome.kind === "target") throw new InvalidTargetError("resource mismatch");
    const updated = outcome.grant;
    for (const [k, v] of this.access) if (v.grantId === updated.id) this.access.delete(k);
    const { accessToken, expiresIn } = this.issueAccess(updated);
    this.cfg.audit({ at: new Date().toISOString(), type: "oauth.token_refreshed", clientId: updated.clientId, ownerId: updated.ownerId, scopes: updated.scopes, outcome: "allow" });
    return { access_token: accessToken, token_type: "Bearer", expires_in: expiresIn, refresh_token: nextRefresh, scope: updated.scopes.join(" ") };
  }

  async verifyAccessToken(accessToken: string): Promise<AuthInfo> {
    const rec = this.access.get(sha256(accessToken));
    const grant = rec && this.state.grants.find((g) => g.id === rec.grantId);
    if (!rec || !grant || grant.revokedAt || rec.expiresAt < nowSec()) throw new InvalidTokenError("invalid or expired token");
    return {
      token: accessToken,
      clientId: rec.clientId,
      scopes: rec.scopes,
      expiresAt: rec.expiresAt,
      resource: new URL(rec.resource),
      extra: { ownerId: rec.ownerId, grantId: rec.grantId },
    };
  }

  private async revokeGrant(grantId: string): Promise<void> {
    await this.mutate((s) => {
      const g = s.grants.find((x) => x.id === grantId);
      if (g && !g.revokedAt) g.revokedAt = nowSec();
    });
    for (const [k, v] of this.access) if (v.grantId === grantId) this.access.delete(k);
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const h = sha256(request.token);
    const acc = this.access.get(h);
    // A refresh token is resolved by its family, so revoking with an already-rotated one still ends the grant.
    const family = familyOf(request.token);
    // Either the current token, or a rotated one this server issued to this client for that grant.
    const grantId =
      acc?.clientId === client.client_id
        ? acc.grantId
        : this.state.grants.find((g) => g.clientId === client.client_id && (g.refreshHash === h || (g.id === family && this.wasIssuedEarlier(g, request.token))))?.id;
    if (!grantId) return; // per RFC 7009, unknown tokens are not an error
    await this.revokeGrant(grantId);
    this.cfg.audit({ at: new Date().toISOString(), type: "oauth.token_revoked", clientId: client.client_id, outcome: "allow" });
  }

  /** Owner-side: list and revoke connected clients (for the backend's settings UI). */
  listGrants(ownerId: string): Array<Pick<Grant, "id" | "clientId" | "scopes" | "createdAt" | "expiresAt"> & { clientName: string | undefined }> {
    return this.state.grants
      .filter((g) => g.ownerId === ownerId && !g.revokedAt && g.expiresAt > nowSec())
      .map((g) => ({
        id: g.id,
        clientId: g.clientId,
        clientName: this.state.clients.find((c) => c.client_id === g.clientId)?.client_name,
        scopes: g.scopes,
        createdAt: g.createdAt,
        expiresAt: g.expiresAt,
      }));
  }

  async revokeGrantForOwner(ownerId: string, grantId: string): Promise<boolean> {
    const g = this.state.grants.find((x) => x.id === grantId && x.ownerId === ownerId);
    if (!g) return false;
    await this.revokeGrant(grantId);
    return true;
  }
}
