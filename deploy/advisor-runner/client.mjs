#!/usr/bin/env node
// Client side of the advisor runner (runner.mjs). Commander uses it, through the
// advisor-codex and advisor-claude wrappers, in place of the codex and claude binaries:
//   node client.mjs <codex|claude> [args...]
// It forwards argv, stdin and the allowlisted provider variables, then copies the
// program's stdout, stderr and exit code back, so the caller sees a normal process.
import net from "node:net";

const SOCKET = process.env.ADVISOR_RUNNER_SOCKET ?? "/advisor-sock/runner.sock";
const PASS = ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL"];

const [tool, ...args] = process.argv.slice(2);
const env = {};
for (const k of PASS) if (process.env[k]) env[k] = process.env[k];

const sock = net.createConnection(SOCKET);
let exited = false;
let buf = "";

sock.on("connect", () => {
  sock.write(JSON.stringify({ tool, args, env }) + "\n");
  process.stdin.on("data", (d) => sock.write(JSON.stringify({ t: "in", d: d.toString("base64") }) + "\n"));
  process.stdin.on("end", () => sock.write(JSON.stringify({ t: "eof" }) + "\n"));
  process.stdin.on("error", () => {});
});
sock.setEncoding("utf8");
sock.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.t === "out") process.stdout.write(Buffer.from(msg.d, "base64"));
    else if (msg.t === "err") process.stderr.write(Buffer.from(msg.d, "base64"));
    else if (msg.t === "exit") {
      exited = true;
      process.exitCode = typeof msg.code === "number" ? msg.code : 1;
      process.stdin.destroy();
    }
  }
});
sock.on("error", (e) => {
  process.stderr.write(`advisor runner unreachable at ${SOCKET}: ${e.code ?? e.message}\n`);
  process.exitCode = 127;
  process.stdin.destroy();
});
sock.on("close", () => {
  if (!exited && process.exitCode === undefined) process.exitCode = 1;
  process.stdin.destroy();
});
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    if (!sock.destroyed) sock.write(JSON.stringify({ t: "kill", signal: "SIGTERM" }) + "\n");
    setTimeout(() => process.exit(143), 2000).unref();
  });
}
