/**
 * Fixed-window failure counter for login. Counts failures only, per key
 * (client address) and globally, so a distributed guesser is also capped.
 * In memory: a restart resets it, which is acceptable next to scrypt cost.
 */
export class FailureLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly perKey: number,
    private readonly global: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Seconds until a retry is allowed, or 0 when allowed now. */
  retryAfter(key: string): number {
    const t = this.now();
    for (const k of [key, "*"]) {
      const h = this.hits.get(k);
      if (!h) continue;
      if (t >= h.resetAt) {
        this.hits.delete(k);
        continue;
      }
      if (h.count >= (k === "*" ? this.global : this.perKey)) return Math.ceil((h.resetAt - t) / 1000);
    }
    return 0;
  }

  fail(key: string): void {
    const t = this.now();
    if (this.hits.size > 10_000) for (const [k, h] of this.hits) if (t >= h.resetAt) this.hits.delete(k);
    for (const k of [key, "*"]) {
      const h = this.hits.get(k);
      if (!h || t >= h.resetAt) this.hits.set(k, { count: 1, resetAt: t + this.windowMs });
      else h.count++;
    }
  }

  succeed(key: string): void {
    this.hits.delete(key);
  }
}
