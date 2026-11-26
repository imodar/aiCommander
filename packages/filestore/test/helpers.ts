import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ActorRef } from "@aicommander/contracts";
import { CommanderStore, type FileStoreOptions } from "../src/index";

export const owner: ActorRef = { kind: "owner", id: "owner-1", displayName: "Owner" };
export const agent: ActorRef = { kind: "agent", id: "claude-code:worker-1" };

const here = path.dirname(fileURLToPath(import.meta.url));
export const CHILD = path.join(here, "fixtures", "child.ts");

export async function tempRoot(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "aic-store-"));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** Tests run on whatever tmp filesystem CI provides; the policy test covers enforcement. */
export const testOpts: FileStoreOptions = { filesystemPolicy: "allow-untrusted-for-tests" };

export function openStore(root: string, extra: FileStoreOptions = {}) {
  return CommanderStore.open(root, { ...testOpts, ...extra });
}

export interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  lines: string[];
  stderr: string;
}

/**
 * Runs test/fixtures/child.ts in a separate process (a real separate writer).
 * `killWhen` lets the parent SIGKILL the child at an arbitrary moment.
 */
export function runChild(
  env: Record<string, string>,
  opts: { killWhen?: (lines: string[]) => boolean; timeoutMs?: number } = {},
): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines: string[] = [];
    let buf = "";
    let stderr = "";
    let killed = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child timed out; stderr: ${stderr}`));
    }, opts.timeoutMs ?? 20_000);
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        lines.push(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
      if (!killed && opts.killWhen?.(lines)) {
        killed = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (buf) lines.push(buf);
      resolve({ code, signal, lines, stderr });
    });
  });
}
