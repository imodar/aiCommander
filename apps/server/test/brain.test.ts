import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classify, IMPORT_LIMITS, readGitHead } from "../src/brain/importer";
import { redactSecrets } from "../src/brain/redact";
import { createProject, login, startServer, type TestServer } from "./helpers";

let s: TestServer | null = null;
const cleanups: string[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  for (const d of cleanups.splice(0)) await rm(d, { recursive: true, force: true });
});

async function fixtureTree() {
  const base = await mkdtemp(path.join(os.tmpdir(), "aic-src-"));
  cleanups.push(base);
  const roots = path.join(base, "repos");
  const repo = path.join(roots, "demo");
  const outside = path.join(base, "outside");
  await mkdir(path.join(repo, ".claude", "agents"), { recursive: true });
  await mkdir(path.join(repo, ".claude", "skills", "tdd"), { recursive: true });
  await mkdir(path.join(repo, "node_modules", "pkg"), { recursive: true });
  await mkdir(path.join(repo, ".git", "refs", "heads"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(repo, "CLAUDE.md"), "# Rules\n\nUse TDD.\n\nAPI_KEY=sk-ant-abcdefghijklmnopqrstuvwxyz0123\n");
  await writeFile(path.join(repo, ".claude", "agents", "reviewer.md"), "reviewer\n");
  await writeFile(path.join(repo, ".claude", "skills", "tdd", "SKILL.md"), "tdd\n");
  await writeFile(path.join(repo, "node_modules", "pkg", "CLAUDE.md"), "should be skipped\n");
  await writeFile(path.join(repo, "README.md"), "not an instruction file\n");
  await writeFile(path.join(outside, "secret.md"), "outside secret\n");
  await symlink(path.join(outside, "secret.md"), path.join(repo, ".claude", "agents", "escape.md"));
  await writeFile(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(path.join(repo, ".git", "refs", "heads", "main"), `${"a".repeat(40)}\n`);
  return { roots, repo, outside };
}

describe("classification and redaction", () => {
  it("imports only instruction files", () => {
    expect(classify("CLAUDE.md")).toBe("root-instructions");
    expect(classify("apps/web/AGENTS.md")).toBe("root-instructions");
    expect(classify(".claude/agents/x.md")).toBe("agent");
    expect(classify(".claude/rules/x.md")).toBe("rule");
    expect(classify(".claude/skills/a/SKILL.md")).toBe("skill");
    expect(classify(".claude/README.md")).toBe("other");
    expect(classify("README.md")).toBeNull();
    expect(classify(".claude/settings.json")).toBeNull();
    expect(classify(".claude/hooks/pre.md")).toBeNull();
  });

  it("redacts common credential formats", () => {
    const input = [
      "token: ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "AKIAABCDEFGHIJKLMNOP",
      "password = hunter2hunter2",
      "postgres://app:s3cretpw@db:5432/x",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
      "keep: <your-token-here> and ${API_TOKEN}",
    ].join("\n");
    const { text, count } = redactSecrets(input);
    expect(text).not.toMatch(/ghp_|AKIAABCD|hunter2|s3cretpw|OPENSSH PRIVATE KEY-----\nabc/);
    expect(text).toContain("<your-token-here>");
    expect(text).toContain("${API_TOKEN}");
    expect(count).toBeGreaterThanOrEqual(5);
  });

  it("redacts env-style, JSON and bearer forms", () => {
    const cases = [
      "DB_PASSWORD=hunter2hunter2",
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY",
      "GITHUB_TOKEN=abcdefabcdefabcdef1234",
      '{"password": "correct horse battery"}',
      "Authorization: Bearer abcdefghijklmnop1234567890",
      "client_secret: 'zzzzzzzzzzzz'",
    ];
    for (const c of cases) {
      const { text, count } = redactSecrets(c);
      expect(count, c).toBeGreaterThan(0);
      expect(text, c).toContain("[REDACTED:");
      expect(text, c).not.toMatch(/hunter2|wJalr|abcdefabcdef|correct horse|abcdefghijklmnop|zzzzzzzz/);
    }
    // Ordinary prose about tokens is left alone.
    expect(redactSecrets("Rotate the token before release.").count).toBe(0);
  });

  it("redacts quoted values that contain the other quote, escapes or $ (issue 4)", () => {
    const cases: Array<[string, string]> = [
      ['{"password": "correct horse\'s battery staple"}', "battery staple"],
      ["secret: 'say \"open sesame\" twice'", "open sesame"],
      ['{"token": "prefix\\"tail-secret-value"}', "tail-secret-value"],
      ['{"api_key": "abc$defghijkl"}', "defghijkl"],
    ];
    for (const [c, leak] of cases) {
      const { text, count } = redactSecrets(c);
      expect(count, c).toBeGreaterThan(0);
      expect(text, c).not.toContain(leak);
    }
    expect(redactSecrets('{"password": "${DB_PASSWORD}"}').text).toContain("${DB_PASSWORD}");
    expect(redactSecrets("token: '<your token here>'").text).toContain("<your token here>");
  });

  it("stays linear on unterminated private-key markers", () => {
    const evil = "-----BEGIN PRIVATE KEY-----\n".repeat(18_000);
    const t0 = performance.now();
    redactSecrets(evil);
    expect(performance.now() - t0).toBeLessThan(300);
  });

  it("stays linear on adversarial input at the importer's per-file limit", () => {
    const n = IMPORT_LIMITS.maxFileBytes;
    const inputs = {
      underscores: "_".repeat(n),
      keyThenUnderscores: `password${"_".repeat(n)}`,
      hyphens: "-".repeat(n),
      openQuotes: "token = '".repeat(n / 9),
      shortValues: "token=abc ".repeat(n / 10),
      jsonKeys: '"token": "'.repeat(n / 10),
      jwtPrefixes: "eyJ".repeat(n / 3),
      urlColons: `a://${"b:".repeat(n / 2)}`,
      bearers: "Bearer abc ".repeat(n / 11),
      // Codex round 2: overlapping assignment suffixes and JWT starts at every hyphen.
      redactedValues: "token=[REDACTED:".repeat(n / 16),
      jwtHyphens: "eyJaaaaaaaa-".repeat(n / 12),
      jwtTwoParts: "eyJaaaaaaaa.eyJaaaaaaaa-".repeat(n / 24),
      jwtDots: "eyJaaaaaaaa.".repeat(n / 12),
    };
    for (const [name, text] of Object.entries(inputs)) {
      const t0 = performance.now();
      redactSecrets(text);
      expect(performance.now() - t0, name).toBeLessThan(500);
    }
  });

  it("redacts JWTs at word boundaries only", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    for (const t of [jwt, `auth=${jwt}`, `x-${jwt}-`, `(${jwt}).`, `a.b.${jwt}`]) {
      const r = redactSecrets(t);
      expect(r.text, t).not.toContain("dozjgNry");
      expect(r.text, t).toContain("[REDACTED:");
    }
    expect(redactSecrets(`x-${jwt}-`).text).toBe("x-[REDACTED:jwt]-");
    expect(redactSecrets("eyJshort.eyJshort.sig").count).toBe(0);
    expect(redactSecrets("noteyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3").count).toBe(0);
  });

  it("still redacts an assignment that follows an already-redacted value", () => {
    const cases = [
      "API_TOKEN=sk-ant-abcdefghijklmnopqrstuvwxyz0123;DB_PASSWORD=hunter2hunter2",
      "API_TOKEN=sk-ant-abcdefghijklmnopqrstuvwxyz0123 DB_PASSWORD=hunter2hunter2",
      "GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789&client_secret=zzzzzzzzzzzz",
      '{"token": "sk-ant-abcdefghijklmnopqrstuvwxyz0123", "password": "correct horse battery"}',
    ];
    for (const c of cases) {
      const r = redactSecrets(c);
      expect(r.text, c).not.toMatch(/hunter2|zzzzzzzz|correct horse|abcdefghijklmnop/);
      expect(r.count, c).toBe(2);
    }
  });

  it("keeps key, quote and separator around a redacted assignment", () => {
    expect(redactSecrets("x-api-key: abcdefghijkl").text).toBe("x-api-key: [REDACTED:assignment]");
    expect(redactSecrets('"secret" = "a b c d e f g h"').text).toBe('"secret" = "[REDACTED:assignment]"');
    expect(redactSecrets("password=short").count).toBe(0);
    expect(redactSecrets("token: 'unterminated value").count).toBe(0);
  });
});

describe("brain import", () => {
  it("reads git metadata only from inside .git, never through a symlinked directory or file", async () => {
    const { repo, outside } = await fixtureTree();
    const git = path.join(repo, ".git");
    expect(await readGitHead(repo)).toEqual({ commit: "a".repeat(40), branch: "main" });

    // refs/heads is a symlink to a directory outside the source: the 64-hex "secret" must not leak.
    const evilRefs = path.join(outside, "refs-heads");
    await mkdir(evilRefs, { recursive: true });
    await writeFile(path.join(evilRefs, "main"), `${"f".repeat(64)}\n`);
    await rm(path.join(git, "refs", "heads"), { recursive: true });
    await symlink(evilRefs, path.join(git, "refs", "heads"));
    expect(await readGitHead(repo)).toEqual({ commit: null, branch: "main" });

    // packed-refs and HEAD as symlinks are refused too.
    await writeFile(path.join(outside, "packed"), `${"e".repeat(40)} refs/heads/main\n`);
    await symlink(path.join(outside, "packed"), path.join(git, "packed-refs"));
    expect(await readGitHead(repo)).toEqual({ commit: null, branch: "main" });
    await writeFile(path.join(outside, "HEAD"), `${"d".repeat(40)}\n`);
    await rm(path.join(git, "HEAD"));
    await symlink(path.join(outside, "HEAD"), path.join(git, "HEAD"));
    expect(await readGitHead(repo)).toEqual({ commit: null, branch: null });
  });

  it("imports read-only with hashes and commit, skips symlinks and vendored copies, redacts secrets", async () => {
    const { roots, repo } = await fixtureTree();
    const before = await readFile(path.join(repo, "CLAUDE.md"));
    s = await startServer({ config: { importRoots: [roots] } });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "demo", [{ kind: "workspace", uri: repo, readOnly: true }]);
    const r = await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/brain/import`, headers: b.headers(), payload: {} });
    expect(r.statusCode, r.body).toBe(201);
    const index = r.json();
    expect(index.source.commit).toBe("a".repeat(40));
    expect(index.source.branch).toBe("main");
    expect(index.documents.map((d: { path: string }) => d.path).sort()).toEqual([".claude/agents/reviewer.md", ".claude/skills/tdd/SKILL.md", "CLAUDE.md"]);
    expect(index.skipped).toEqual([{ path: ".claude/agents/escape.md", reason: "symlink" }]);
    const claude = index.documents.find((d: { path: string }) => d.path === "CLAUDE.md");
    expect(claude.sourceSha256).toBe(createHash("sha256").update(before).digest("hex"));
    expect(claude.redactions).toBe(1);
    expect(claude.applicability).toBe("unknown");

    const doc = await s.app.inject({ url: `/api/projects/${p.id}/brain/${claude.id}`, headers: { cookie: b.cookie } });
    expect(doc.statusCode).toBe(200);
    expect(doc.json().data.markdown).toContain("[REDACTED:");
    expect(doc.json().data.markdown).not.toContain("sk-ant-");
    // Source untouched.
    expect(await readFile(path.join(repo, "CLAUDE.md"))).toEqual(before);

    const idx = await s.app.inject({ url: `/api/projects/${p.id}/brain`, headers: { cookie: b.cookie } });
    expect(idx.json().data.documents).toHaveLength(3);

    // Tampering with the stored copy is detected, not served.
    await writeFile(path.join(s.ctx.config.dataRoot, "projects", p.id, "brain", `${claude.id}.md`), "tampered");
    const t = await s.app.inject({ url: `/api/projects/${p.id}/brain/${claude.id}`, headers: { cookie: b.cookie } });
    expect(t.statusCode).toBe(500);
    expect(t.json().error.code).toBe("storage_corrupt");
  });

  it("records imports in the security log and removes superseded snapshot files", async () => {
    const { roots, repo } = await fixtureTree();
    s = await startServer({ config: { importRoots: [roots] } });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "demo", [{ kind: "workspace", uri: repo, readOnly: true }]);
    const brainDir = path.join(s.ctx.config.dataRoot, "projects", p.id, "brain");
    const first = (await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/brain/import`, headers: b.headers(), payload: {} })).json();
    const oldClaude = first.documents.find((d: { path: string }) => d.path === "CLAUDE.md").id;
    await writeFile(path.join(repo, "CLAUDE.md"), "# Changed instructions\n");
    const second = (await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/brain/import`, headers: b.headers(), payload: {} })).json();
    const files = (await readdir(brainDir)).filter((f) => f.endsWith(".md")).sort();
    expect(files).toEqual(second.documents.map((d: { id: string }) => `${d.id}.md`).sort());
    expect(files).not.toContain(`${oldClaude}.md`);
    // A failed import is recorded too, and changes nothing.
    expect((await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/brain/import`, headers: b.headers(), payload: { sourceIndex: 5 } })).statusCode).toBe(400);
    const log = (await s.ctx.security.all()).filter((e) => e.type === "brain.imported");
    expect(log.map((e) => e.outcome)).toEqual(["succeeded", "succeeded", "failed"]);
    expect(log[1]!.detail).toMatch(/3 document\(s\).*1 superseded snapshot file\(s\) removed/);
    expect(log[0]!.projectId).toBe(p.id);
  });

  it("refuses sources outside the import roots, git URLs, and a disabled importer", async () => {
    const { roots, outside, repo } = await fixtureTree();
    s = await startServer({ config: { importRoots: [roots] } });
    const b = await login(s.app);
    const cases: Array<[unknown, number]> = [
      [{ kind: "workspace", uri: outside, readOnly: true }, 403],
      [{ kind: "workspace", uri: `${repo}/../../outside`, readOnly: true }, 403],
      [{ kind: "workspace", uri: "relative/path", readOnly: true }, 400],
      [{ kind: "git", uri: "https://github.com/imodar/plusINTRANET", readOnly: true }, 400],
    ];
    let i = 0;
    for (const [ref, status] of cases) {
      const p = await createProject(s.app, b, `case-${i++}`, [ref]);
      const r = await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/brain/import`, headers: b.headers(), payload: {} });
      expect(r.statusCode, JSON.stringify(ref)).toBe(status);
    }
    // Symlinked directory pointing outside the roots is resolved and refused.
    await symlink(outside, path.join(roots, "sneaky"));
    const p = await createProject(s.app, b, "sneaky", [{ kind: "workspace", uri: path.join(roots, "sneaky"), readOnly: true }]);
    expect((await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/brain/import`, headers: b.headers(), payload: {} })).statusCode).toBe(403);

    await s.close();
    s = await startServer();
    const b2 = await login(s.app);
    const p2 = await createProject(s.app, b2, "demo", [{ kind: "workspace", uri: repo, readOnly: true }]);
    expect((await s.app.inject({ method: "POST", url: `/api/projects/${p2.id}/brain/import`, headers: b2.headers(), payload: {} })).statusCode).toBe(403);
    const none = await s.app.inject({ url: `/api/projects/${p2.id}/brain`, headers: { cookie: b2.cookie } });
    expect(none.json()).toMatchObject({ data: null, capability: "disabled", freshness: "unknown" });
  });

  // Real data: the plusINTRANET checkout, when present (cloned read-only for this check).
  const real = process.env.AIC_REAL_SOURCE ?? "/home/user/plusintranet";
  it.skipIf(!existsSync(path.join(real, "CLAUDE.md")))("imports the real plusINTRANET instructions read-only", async () => {
    const head = await readGitHead(real);
    const gitHead = execFileSync("git", ["-C", real, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    expect(head.commit).toBe(gitHead);
    const status = () => execFileSync("git", ["-C", real, "status", "--porcelain"], { encoding: "utf8" });
    const before = status();
    s = await startServer({ config: { importRoots: [path.dirname(real)] } });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "plusintranet", [{ kind: "workspace", uri: real, readOnly: true }]);
    const r = await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/brain/import`, headers: b.headers(), payload: {} });
    expect(r.statusCode, r.body).toBe(201);
    const index = r.json();
    expect(index.source.commit).toBe(gitHead);
    const paths: string[] = index.documents.map((d: { path: string }) => d.path);
    expect(paths).toContain("CLAUDE.md");
    expect(paths.some((x) => x.startsWith(".claude/agents/"))).toBe(true);
    for (const d of index.documents) {
      const bytes = await readFile(path.join(real, d.path));
      expect(d.sourceSha256, d.path).toBe(createHash("sha256").update(bytes).digest("hex"));
    }
    expect(status()).toBe(before);
    console.log(`plusINTRANET @ ${gitHead.slice(0, 7)}: ${index.documents.length} documents, ${index.skipped.length} skipped, ${index.documents.reduce((n: number, d: { redactions: number }) => n + d.redactions, 0)} redactions`);
  });
});
