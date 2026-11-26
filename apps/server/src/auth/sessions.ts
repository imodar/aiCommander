import { createHash, randomBytes } from "node:crypto";
import type { ActorRef } from "@aicommander/contracts";

/**
 * Browser login sessions, held in memory. The cookie carries a random 256-bit
 * token; only its SHA-256 is kept, so a heap dump does not yield usable
 * cookies. A server restart signs everyone out (acceptable for a single-owner
 * console; persisting sessions would put bearer secrets on the data volume).
 */
export interface LoginSession {
  actor: ActorRef;
  csrfToken: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

const MAX_SESSIONS = 32;

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class SessionStore {
  private readonly sessions = new Map<string, LoginSession>();

  constructor(
    private readonly idleMs: number,
    private readonly absoluteMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  create(actor: ActorRef): { token: string; session: LoginSession } {
    this.sweep();
    while (this.sessions.size >= MAX_SESSIONS) {
      // Evict the oldest; Map iteration is insertion order.
      const oldest = this.sessions.keys().next().value!;
      this.sessions.delete(oldest);
    }
    const token = randomBytes(32).toString("base64url");
    const t = this.now();
    const session: LoginSession = {
      actor,
      csrfToken: randomBytes(32).toString("base64url"),
      createdAt: t,
      lastSeenAt: t,
      expiresAt: Math.min(t + this.idleMs, t + this.absoluteMs),
    };
    this.sessions.set(digest(token), session);
    return { token, session };
  }

  /** Returns the live session and slides its idle expiry, or null. */
  touch(token: string): LoginSession | null {
    if (token.length < 40 || token.length > 64) return null;
    const key = digest(token);
    const s = this.sessions.get(key);
    if (!s) return null;
    const t = this.now();
    if (t >= s.expiresAt) {
      this.sessions.delete(key);
      return null;
    }
    s.lastSeenAt = t;
    s.expiresAt = Math.min(t + this.idleMs, s.createdAt + this.absoluteMs);
    return s;
  }

  /** Like touch, but does not extend the idle expiry (used by long-lived SSE re-checks). */
  peek(token: string): LoginSession | null {
    if (token.length < 40 || token.length > 64) return null;
    const s = this.sessions.get(digest(token));
    if (!s || this.now() >= s.expiresAt) return null;
    return s;
  }

  destroy(token: string): void {
    this.sessions.delete(digest(token));
  }

  get size(): number {
    return this.sessions.size;
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, s] of this.sessions) if (t >= s.expiresAt) this.sessions.delete(k);
  }
}
