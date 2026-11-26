// node --test deploy/advisor-runner/runner.test.mjs
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(path.join(os.tmpdir(), "advisor-runner-"));
const fake = path.join(dir, "fake-codex");
// Prints its argv, cwd, HOME, two env checks, echoes stdin, exits with 3.
writeFileSync(
  fake,
  `#!/bin/sh\necho "args:$*"\necho "cwd:$(pwd)"\necho "home:$HOME"\necho "key:\${OPENAI_API_KEY:-none}"\necho "leak:\${SECRET_LEAK:-none}"\ncat\necho "to-stderr" >&2\nexit 3\n`,
);
chmodSync(fake, 0o755);
const work = mkdtempSync(path.join(os.tmpdir(), "advisor-work-"));
process.env.ADVISOR_CODEX_BIN = fake;
process.env.ADVISOR_CLAUDE_BIN = path.join(dir, "missing-claude");
const sock = path.join(dir, "runner.sock");
const { listen, parseRequest } = await import("./runner.mjs");

function runClient(args, input, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(here, "client.mjs"), ...args], {
      env: { ...process.env, ADVISOR_RUNNER_SOCKET: sock, ...extraEnv },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end(input);
  });
}

test("parseRequest allows only the two tools and drops unlisted variables", () => {
  assert.equal(parseRequest('{"tool":"bash","args":[]}'), "unknown tool");
  assert.equal(parseRequest('{"tool":"__proto__","args":[]}'), "unknown tool");
  assert.equal(parseRequest('{"tool":"codex","args":"x"}'), "args must be an array");
  assert.equal(parseRequest("nope"), "request is not JSON");
  const ok = parseRequest(JSON.stringify({ tool: "codex", args: ["a"], env: { OPENAI_API_KEY: "k", CODEX_HOME: "/secrets", PATH: "/tmp" } }));
  assert.deepEqual(ok, { tool: "codex", args: ["a"], env: { OPENAI_API_KEY: "k" } });
});

test("client proxies argv, stdin, stdout, stderr and the exit code through the runner", async () => {
  const server = await listen(sock, { workdir: work });
  try {
    const r = await runClient(["codex", "exec", "--json", "hello world"], "from-stdin\n", { OPENAI_API_KEY: "sk-test", SECRET_LEAK: "x" });
    assert.equal(r.code, 3);
    assert.match(r.out, /args:exec --json hello world/);
    assert.match(r.out, new RegExp(`cwd:${work}`));
    assert.match(r.out, /key:sk-test/);
    assert.match(r.out, /leak:none/);
    assert.match(r.out, /from-stdin/);
    assert.match(r.err, /to-stderr/);

    const bad = await runClient(["sh", "-c", "id"], "");
    assert.equal(bad.code, 2);
    assert.match(bad.err, /unknown tool/);

    const missing = await runClient(["claude", "--version"], "");
    assert.notEqual(missing.code, 0);
    assert.match(missing.err, /could not start claude/);
  } finally {
    server.close();
  }
});

test("client reports an unreachable runner with exit 127", async () => {
  const r = await runClient(["codex", "--version"], "", { ADVISOR_RUNNER_SOCKET: path.join(dir, "none.sock") });
  assert.equal(r.code, 127);
  assert.match(r.err, /advisor runner unreachable/);
});
