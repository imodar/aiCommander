/**
 * Login attempt limiter. An attempt is reserved *before* the password check
 * (so parallel requests cannot all pass a count of zero) and refunded when it
 * succeeds. Limits are per key (client address) only: a global lockout would
 * let anyone lock the owner out, so global pressure is handled by capping
 * concurrent password checks instead (see app.ts). In memory: a restart resets
 * it, which is acceptable next to scrypt cost.
 */
export class LoginLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly perKey: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Reserves one attempt. Returns 0 when allowed, else seconds until a retry is allowed. */
  reserve(key: string): number {
    const t = this.now();
    if (this.hits.size > 10_000) for (const [k, h] of this.hits) if (t >= h.resetAt) this.hits.delete(k);
    const h = this.hits.get(key);
    if (!h || t >= h.resetAt) {
      this.hits.set(key, { count: 1, resetAt: t + this.windowMs });
      return 0;
    }
    if (h.count >= this.perKey) return Math.ceil((h.resetAt - t) / 1000);
    h.count++;
    return 0;
  }

  /** A successful sign-in clears the key's failures. */
  succeed(key: string): void {
    this.hits.delete(key);
  }
}
