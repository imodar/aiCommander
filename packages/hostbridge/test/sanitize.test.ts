import { describe, expect, it } from "vitest";
import { redactPemBlocks, sanitizeLogText } from "../src/sanitize";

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

  it("redacts the whole value however long it is", () => {
    const long = "Q".repeat(600);
    for (const line of [`password=${long}`, `cookie: "${"c".repeat(513)}"`, `Authorization: Bearer ${long}`, `token ${long}`, `url https://u:${long}@h`, `k ghp_${long}`, `k sk-ant-${long}`]) {
      const r = sanitizeLogText(line);
      expect(r.text, line.slice(0, 20)).not.toMatch(/[Qc]{8}/);
    }
  });

  it("finds secret assignments embedded in non-secret values", () => {
    for (const line of [
      '{"message":"password=hunter2"}',
      'msg="login ok api_key=abc123def"',
      "detail: token=zzz9 user=bob",
      "a=b=c password=hunter2",
    ]) {
      const r = sanitizeLogText(line);
      expect(r.text, line).not.toMatch(/hunter2|abc123def|zzz9/);
      expect(r.redactions, line).toBeGreaterThan(0);
    }
    expect(sanitizeLogText('{"message":"password=hunter2"}').text).toBe('{"message":"password=[REDACTED]"}');
  });

  it("keeps quoting intact and leaves non-secret assignments alone", () => {
    expect(sanitizeLogText('{"user":"bob","password":"p w d","n":1}').text).toBe('{"user":"bob","password":"[REDACTED]","n":1}');
    expect(sanitizeLogText("status=200 path=/x").text).toBe("status=200 path=/x");
    expect(sanitizeLogText("password='unterminated value here").text).toBe("password='[REDACTED]'");
  });
});


describe("escape-aware quoted values and multi-line keys (issue 5)", () => {
  it("redacts a quoted value containing an escaped quote, suffix included", () => {
    const r = sanitizeLogText('{"password":"prefix\\"hunter2"}');
    expect(r.text).not.toContain("hunter2");
    expect(r.text).not.toContain("prefix");
    expect(r.text).toBe('{"password":"[REDACTED]"}');
  });

  it("redacts an embedded password=\\\"...\\\" value inside a JSON string", () => {
    const r = sanitizeLogText('{"msg":"login password=\\"hunter2 extra\\" ok"}');
    expect(r.text).not.toContain("hunter2");
    expect(r.text).not.toContain("extra");
    expect(r.text).toContain(" ok");
  });

  it("redacts a private key body that spans lines, per stream", () => {
    const lines = [
      { stream: "stdout", text: "starting" },
      { stream: "stdout", text: "-----BEGIN PRIVATE KEY-----" },
      { stream: "stderr", text: "unrelated error" },
      { stream: "stdout", text: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC" },
      { stream: "stdout", text: "AoIBAQC7VJTUt9Us8cKjMzEfYyjiWA4R" },
      { stream: "stdout", text: "-----END PRIVATE KEY----- done" },
      { stream: "stdout", text: "listening" },
    ];
    const r = redactPemBlocks(lines);
    const all = r.lines.map((l) => l.text).join("\n");
    expect(all).not.toContain("MIIEvQ");
    expect(all).not.toContain("AoIBAQ");
    expect(r.lines.map((l) => l.text)).toEqual(["starting", "[REDACTED:private-key]", "unrelated error", "[REDACTED:private-key]", "[REDACTED:private-key]", "[REDACTED:private-key] done", "listening"]);
    expect(r.redactions).toBe(1);
  });

  it("redacts earlier lines when the tail cut off the BEGIN marker", () => {
    const r = redactPemBlocks([
      { stream: "stdout", text: "AoIBAQC7VJTUt9Us8cKjMzEfYyjiWA4R" },
      { stream: "stdout", text: "-----END RSA PRIVATE KEY-----" },
      { stream: "stdout", text: "after" },
    ]);
    expect(r.lines.map((l) => l.text)).toEqual(["[REDACTED:private-key]", "[REDACTED:private-key]", "after"]);
  });

  it("redacts to the end when a key never ends", () => {
    const r = redactPemBlocks([{ stream: "stdout", text: "-----BEGIN EC PRIVATE KEY-----" }, { stream: "stdout", text: "MHcCAQEEIBkg" }]);
    expect(r.lines.every((l) => l.text === "[REDACTED:private-key]")).toBe(true);
  });
});
