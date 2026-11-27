#!/usr/bin/env node
// Advisor runner. Runs in its own container as the advisor user (uid 10002), with only
// the advisor's home volume and the shared socket volume mounted: it cannot see
// Commander's /data or /secrets, and Commander cannot read the advisor's sign-in.
//
// It listens on a unix socket (mode 0660, shared group) and runs exactly one of two
// fixed programs per connection: /usr/local/bin/codex or /usr/local/bin/claude. The
// caller chooses only the arguments, stdin and a few allowlisted variables (API keys
// assigned on the Accounts page). The environment and working directory are fixed here.
//
// Protocol: newline-delimited JSON. The first client line is
//   {"tool":"codex"|"claude","args":[...],"env":{...}}
// then {"t":"in","d":<base64>}, {"t":"eof"} or {"t":"kill"}. The runner answers with
//   {"t":"out"|"err","d":<base64>} and finally {"t":"exit","code":n,"signal":s}.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SOCKET = process.env.ADVISOR_RUNNER_SOCKET ?? "/advisor-sock/runner.sock";
const HOME = process.env.ADVISOR_HOME ?? "/home/advisor";
const WORKDIR = process.env.ADVISOR_WORKDIR ?? path.join(HOME, "work");
const MAX_CONCURRENT = Number(process.env.ADVISOR_RUNNER_MAX ?? 4);
const TIMEOUT_MS = Number(process.env.ADVISOR_RUNNER_TIMEOUT_MS ?? 20 * 60_000);
const MAX_ARGS = 256;
const MAX_ARG_LEN = 256 * 1024;
const MAX_LINE = 8 * 1024 * 1024;

export const TOOLS = {
  codex: process.env.ADVISOR_CODEX_BIN ?? "/usr/local/bin/codex",
  claude: process.env.ADVISOR_CLAUDE_BIN ?? "/usr/local/bin/claude",
};

// Variables a caller may pass through: model provider keys and endpoints only.
// Never paths (CODEX_HOME, CLAUDE_CONFIG_DIR, HOME, PATH): the advisor keeps its own profile.
export const PASS_ENV = new Set([
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
]);

export function baseEnv() {
  const env = { HOME, PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", NODE_ENV: "production" };
  for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS"]) if (process.env[k]) env[k] = process.env[k];
  return env;
}

/** Validates the first line. Returns {tool, args, env} or an error string. */
export function parseRequest(line) {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return "request is not JSON";
  }
  if (!req || typeof req !== "object") return "request is not an object";
  if (typeof req.tool !== "string" || !Object.hasOwn(TOOLS, req.tool)) return "unknown tool";
  if (!Array.isArray(req.args) || req.args.length > MAX_ARGS) return "args must be an array";
  if (!req.args.every((a) => typeof a === "string" && a.length <= MAX_ARG_LEN && !a.includes("\0"))) return "bad argument";
  const env = {};
  if (req.env !== undefined) {
    if (!req.env || typeof req.env !== "object" || Array.isArray(req.env)) return "env must be an object";
    for (const [k, v] of Object.entries(req.env)) {
      if (!PASS_ENV.has(k)) continue; // dropped: never reaches the program
      if (typeof v !== "string" || v.length > 4096 || v.includes("\0")) return "bad env value";
      env[k] = v;
    }
  }
  return { tool: req.tool, args: req.args, env };
}

const b64 = (s) => Buffer.from(s).toString("base64");

function send(sock, msg) {
  if (!sock.destroyed && sock.writable) sock.write(JSON.stringify(msg) + "\n");
}

export function createRunner({ maxConcurrent = MAX_CONCURRENT, timeoutMs = TIMEOUT_MS, workdir = WORKDIR } = {}) {
  let active = 0;
  return function handle(sock) {
    let buf = "";
    let child = null;
    let done = false;
    const finish = (code, signal) => {
      if (done) return;
      done = true;
      send(sock, { t: "exit", code, signal });
      sock.end();
    };
    const onLine = (line) => {
      if (done) return;
      if (!child) {
        const req = parseRequest(line);
        if (typeof req === "string") {
          send(sock, { t: "err", d: b64(`advisor-runner: ${req}\n`) });
          return finish(2, null);
        }
        if (active >= maxConcurrent) {
          send(sock, { t: "err", d: b64("advisor-runner: busy, try again\n") });
          return finish(75, null);
        }
        active++;
        child = spawn(TOOLS[req.tool], req.args, { cwd: workdir, env: { ...baseEnv(), ...req.env }, stdio: ["pipe", "pipe", "pipe"] });
        const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
        child.stdout.on("data", (d) => send(sock, { t: "out", d: d.toString("base64") }));
        child.stderr.on("data", (d) => send(sock, { t: "err", d: d.toString("base64") }));
        child.stdin.on("error", () => {});
        child.on("error", (e) => send(sock, { t: "err", d: b64(`advisor-runner: could not start ${req.tool}: ${e.code ?? e.message}\n`) }));
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          active--;
          finish(code ?? (signal ? 128 : 127), signal);
        });
        return;
      }
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.t === "in" && typeof msg.d === "string") child.stdin.write(Buffer.from(msg.d, "base64"));
      else if (msg.t === "eof") child.stdin.end();
      else if (msg.t === "kill") child.kill(msg.signal === "SIGKILL" ? "SIGKILL" : "SIGTERM");
    };
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buf += chunk;
      if (buf.length > MAX_LINE) return sock.destroy();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line) onLine(line);
      }
    });
    // The caller went away: stop the program it started.
    sock.on("close", () => {
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    });
    sock.on("error", () => {});
  };
}

export function listen(socketPath = SOCKET, opts = {}) {
  mkdirSync(path.dirname(socketPath), { recursive: true });
  if (existsSync(socketPath)) unlinkSync(socketPath);
  const server = net.createServer(createRunner(opts));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o660);
      resolve(server);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  mkdirSync(WORKDIR, { recursive: true });
  const server = await listen();
  console.log(`advisor-runner listening on ${SOCKET} as uid ${process.getuid?.()}`);
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
