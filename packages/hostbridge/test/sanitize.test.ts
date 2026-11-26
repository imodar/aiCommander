import { describe, expect, it } from "vitest";
import { sanitizeLogText } from "../src/sanitize";

describe("sanitizeLogText", () => {
  const cases: Array<[string, string]> = [
    ["password=hunter2 user=bob", "hunter2"],
    ['{"api_key":"abcd1234efgh"}', "abcd1234efgh"],
    ["DB_PASSWORD: s3cr3t!", "s3cr3t!"],
    ["Authorization: Bearer abcdefghijklmnop", "abcdefghijklmnop"],
    ["connecting to postgres://app:pa55w0rd@db:5432/x", "pa55w0rd"],
    ["key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAA", "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAA"],
    ["key sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX", "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX"],
    ["gh token ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["aws AKIAABCDEFGHIJKLMNOP", "AKIAABCDEFGHIJKLMNOP"],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl", "eyJzdWIiOiIxIn0"],
    ["-----BEGIN RSA PRIVATE KEY----- MIIEow -----END RSA PRIVATE KEY-----", "MIIEow"],
  ];
  for (const [input, secret] of cases) {
    it(`redacts ${JSON.stringify(input.slice(0, 30))}`, () => {
      const r = sanitizeLogText(input);
      expect(r.text).not.toContain(secret);
      expect(r.redactions).toBeGreaterThan(0);
    });
  }

  it("keeps ordinary text unchanged", () => {
    expect(sanitizeLogText("GET /health 200 3ms")).toEqual({ text: "GET /health 200 3ms", redactions: 0 });
  });

  it("strips ANSI escapes and control characters (terminal injection)", () => {
    const r = sanitizeLogText("\x1b[31mred\x1b[0m \x1b]0;title\x07bell\x00\x08x");
    expect(r.text).not.toMatch(/[\x00-\x08\x1b]/);
    expect(r.text).toContain("red");
    expect(r.text).not.toContain("title");
  });

  it("caps very long lines", () => {
    expect(sanitizeLogText("a".repeat(10_000)).text.length).toBeLessThan(4100);
  });

  it("stays linear on adversarial input (no catastrophic backtracking)", () => {
    const fill = (p: string, n: number) => p.repeat(Math.ceil(n / p.length)).slice(0, n);
    for (const p of ["a", "pass", "x=", "token ", "http://a:", "eyJaaaaa.", "sk-", '"a":', "ghp_", "\x1b]", "a.b-c_", "auth: ", "-----BEGIN PRIVATE KEY-----"]) {
      for (const n of [8_000, 100_000]) {
        const t = performance.now();
        sanitizeLogText(fill(p, n));
        expect(performance.now() - t, `${JSON.stringify(p)} x ${n}`).toBeLessThan(50);
      }
    }
  });

  it("bounds input before matching and never leaks half a secret at the cut", () => {
    const secret = "ghp_" + "Z".repeat(40);
    const line = "x ".repeat(4094) + secret; // the token straddles the 8192-char bound
    const r = sanitizeLogText(line);
    expect(r.text).not.toContain("ghp_");
    expect(r.text.endsWith("…[truncated]")).toBe(true);
  });
});

