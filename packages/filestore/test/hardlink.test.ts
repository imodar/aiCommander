import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isStoreError } from "../src/index";
import { openStore, tempRoot } from "./helpers";

// Follow-up issue 1: the writer lock publishes each generation with link().
const linkMode = vi.hoisted(() => ({ fail: null as string | null }));
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    link: async (a: string, b: string) => {
      if (linkMode.fail) throw Object.assign(new Error(`${linkMode.fail}: operation not permitted, link`), { code: linkMode.fail });
      return real.link(a, b);
    },
  };
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  linkMode.fail = null;
  for (const c of cleanups.splice(0)) await c();
});

describe("writer lock and hard links", () => {
  it.each(["EPERM", "ENOTSUP", "EXDEV"])("a filesystem without hard links (%s) fails startup with a clear error", async (code) => {
    const t = await tempRoot();
    cleanups.push(t.cleanup);
    linkMode.fail = code;
    const err = await openStore(t.root).then(
      () => null,
      (e: unknown) => e,
    );
    expect(isStoreError(err, "UNSAFE_FILESYSTEM")).toBe(true);
    expect((err as Error).message).toMatch(/hard links/);
    // Nothing half-published is left behind.
    const locks = await readdir(path.join(t.root, "system", "locks")).catch(() => [] as string[]);
    expect(locks.filter((n) => n.startsWith(".pending."))).toEqual([]);
  });

  it("removes staging files left by a crashed contender, but not a fresh one", async () => {
    const t = await tempRoot();
    cleanups.push(t.cleanup);
    const dir = path.join(t.root, "system", "locks");
    await mkdir(dir, { recursive: true });
    const old = path.join(dir, ".pending.writer.000000000001.lock.deadbeef");
    const fresh = path.join(dir, ".pending.writer.000000000001.lock.cafebabe");
    await writeFile(old, "{}");
    await writeFile(fresh, "{}");
    const past = new Date(Date.now() - 5 * 60_000);
    await utimes(old, past, past);
    const store = await openStore(t.root);
    try {
      const names = await readdir(dir);
      expect(names).not.toContain(path.basename(old));
      expect(names).toContain(path.basename(fresh));
    } finally {
      await store.close();
    }
  });
});
