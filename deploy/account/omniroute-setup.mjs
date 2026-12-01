#!/usr/bin/env node
// Locks OmniRoute down to free, official API providers and gives Commander its own key.
// install.sh and update.sh run it after OmniRoute starts; safe to run again any time:
//
//   node omniroute-setup.mjs <omniroute-bin> <omniroute.env> <key-file>
//
// What it enforces on every run (an owner change in OmniRoute's dashboard is put back):
//   - hidePaidModels: paid models are left out of the model list and of auto routing
//   - excludeTosAvoid: providers OmniRoute itself marks "tos: avoid" are never routed to
//   - blockedProviders: every provider that does not use an official API key is blocked:
//     subscription sign-ins (Claude, ChatGPT/Codex, Copilot, Cursor...), web-cookie and
//     keyless scrapers, cloud agents and upstream proxies. Only "api-key" and "local"
//     providers stay usable, and only with keys the owner adds in OmniRoute's dashboard.
//   - Commander's key: created once (written to <key-file>, mode 600), with a daily spend
//     cap of $0.01 so a paid model that slips through stops at once.
// It never prints a secret. Exit 0 = done; non-zero = see the message (OmniRoute keeps running).
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { promisify } from "node:util";

const [bin, envFile, keyFile] = process.argv.slice(2);
if (!bin || !envFile || !keyFile) {
  console.error("usage: omniroute-setup.mjs <omniroute-bin> <omniroute.env> <key-file>");
  process.exit(2);
}

/** Categories whose providers stay usable: official API keys and local models. */
const ALLOWED = new Set(["api-key", "local", "search", "audio-only", "system"]);
const KEY_NAME = "aicommander";
const DAILY_CAP_USD = 0.01;

const env = Object.fromEntries(
  readFileSync(envFile, "utf8")
    .split("\n")
    .map((l) => /^\s*([A-Z0-9_]+)=(.*)$/.exec(l))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^['"]|['"]$/g, "")]),
);
const base = `http://127.0.0.1:${env.PORT || "20128"}`;
let cookie = "";

async function api(path, init = {}) {
  const res = await fetch(base + path, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(init.headers || {}) },
  });
  const set = res.headers.getSetCookie?.() ?? [];
  const auth = set.map((c) => c.split(";")[0]).find((c) => c.startsWith("auth_token="));
  if (auth) cookie = auth;
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

function fail(msg) {
  console.error(`omniroute-setup: ${msg}`);
  process.exit(1);
}

// 1. Sign in with the dashboard password from omniroute.env.
if (!env.INITIAL_PASSWORD) fail(`no INITIAL_PASSWORD in ${envFile}`);
const login = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ password: env.INITIAL_PASSWORD }) }).catch((e) => fail(`OmniRoute does not answer on ${base} (${e.message})`));
if (login.status !== 200 || !cookie) {
  fail(`could not sign in to OmniRoute (HTTP ${login.status}). If you changed the dashboard password, put the new one in INITIAL_PASSWORD in ${envFile}`);
}

// 2. Which providers to block: everything outside the allowed categories (from OmniRoute's own catalog).
const { stdout } = await promisify(execFile)(bin, ["providers", "available", "--json"], {
  env: { ...process.env, ...env },
  timeout: 60_000,
  maxBuffer: 16 * 1024 * 1024,
}).catch((e) => fail(`could not read OmniRoute's provider catalog (${e.message})`));
let catalog;
try {
  catalog = JSON.parse(stdout.slice(stdout.indexOf("{")));
} catch {
  fail("OmniRoute's provider catalog is not JSON");
}
const blocked = new Set();
for (const p of catalog.providers ?? []) {
  if (ALLOWED.has(p.category)) continue;
  for (const id of [p.id, p.alias]) if (typeof id === "string" && id) blocked.add(id);
}
if (blocked.size < 20) fail(`the catalog looks wrong (only ${blocked.size} providers to block); nothing was changed`);

const settings = { hidePaidModels: true, excludeTosAvoid: true, blockedProviders: [...blocked].sort() };
const s = await api("/api/settings", { method: "PATCH", body: JSON.stringify(settings) });
if (s.status !== 200 || s.body?.hidePaidModels !== true) fail(`could not save the free-only settings (HTTP ${s.status})`);
console.log(`free-only settings applied: paid models hidden, ${blocked.size} non-API-key providers blocked`);

// 3. Commander's own key: kept while it works, created when missing or rejected.
const works = async (key) => (await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20_000) })).status === 200;
let key = existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "";
let keyId = null;
const keys = await api("/api/keys");
const list = Array.isArray(keys.body) ? keys.body : (keys.body?.keys ?? keys.body?.data ?? []);
if (!key || !(await works(key))) {
  const c = await api("/api/keys", { method: "POST", body: JSON.stringify({ name: KEY_NAME }) });
  if (c.status >= 300 || typeof c.body?.key !== "string") fail(`could not create Commander's key (HTTP ${c.status})`);
  key = c.body.key;
  keyId = c.body.id;
  writeFileSync(`${keyFile}.new`, `${key}\n`, { mode: 0o600 });
  renameSync(`${keyFile}.new`, keyFile);
  console.log(`created Commander's OmniRoute key (saved to ${keyFile})`);
} else {
  keyId = list.find((k) => k?.name === KEY_NAME)?.id ?? null;
  console.log("Commander's OmniRoute key works");
}
if (keyId) {
  const p = await api(`/api/keys/${encodeURIComponent(keyId)}`, { method: "PATCH", body: JSON.stringify({ usageLimitEnabled: true, dailyUsageLimitUsd: DAILY_CAP_USD }) });
  console.log(p.status === 200 ? `spend cap on Commander's key: $${DAILY_CAP_USD} a day` : `could not set the spend cap on Commander's key (HTTP ${p.status})`);
}
