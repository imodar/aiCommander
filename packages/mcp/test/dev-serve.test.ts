import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));

it("dev runner: one-time login key works once, then is consumed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aic-dev-"));
  const data = path.join(dir, "data");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(data, { mode: 0o700 });
  await writeFile(path.join(dir, "key"), randomBytes(32), { mode: 0o600 });
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["--import", "tsx", path.join(here, "..", "dev", "serve.ts")], {
    env: { ...process.env, DATA_DIR: data, PUBLIC_BASE_URL: `http://127.0.0.1:${port}`, MCP_SIGNING_KEY_FILE: path.join(dir, "key"), PORT: String(port), AICOMMANDER_DEV_ALLOW_UNTRUSTED_FS: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const link = await new Promise<string>((resolve, reject) => {
      let out = "";
      let err = "";
      child.stdout.on("data", (b) => {
        out += b;
        const m = /(http:\/\/\S+\/dev-login\?key=\S+)/.exec(out);
        if (m) resolve(m[1]!);
      });
      child.stderr.on("data", (b) => (err += b));
      child.on("exit", (c) => reject(new Error(`exited ${c}: ${err}`)));
      setTimeout(() => reject(new Error("timeout: " + err)), 20_000);
    });
    const first = await fetch(link, { redirect: "manual" });
    expect(first.status).toBe(302);
    const cookie = first.headers.get("set-cookie")!.split(";")[0]!;
    const second = await fetch(link, { redirect: "manual" });
    expect(second.status).toBe(401);
    // the session from the first use is valid
    const again = await fetch(`http://127.0.0.1:${port}/dev-login?return=${encodeURIComponent("/authorize?x=1")}`, { redirect: "manual", headers: { cookie } });
    expect(again.status).toBe(302);
    expect(again.headers.get("location")).toBe("/authorize?x=1");
  } finally {
    child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});
