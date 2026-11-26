import { describe, expect, it } from "vitest";
import { safeReturnPath } from "../src/routes/Login";

describe("safeReturnPath", () => {
  it.each([
    ["/authorize?client_id=abc&state=x", "/authorize?client_id=abc&state=x"],
    ["/p/prj_1/chat#m", "/p/prj_1/chat#m"],
  ])("accepts same-origin path %s", (v, out) => expect(safeReturnPath(v)).toBe(out));

  it.each([
    null,
    "",
    "//evil.example/x",
    "/\\evil.example",
    "https://evil.example/",
    "javascript:alert(1)",
    "authorize",
    "/\tx",
    "/a\\b",
    "/.//evil.example",
    "/..//evil.example/x",
    "/./\\evil.example",
    "/%2e//evil.example",
    "/" + "a".repeat(3000),
  ])("rejects %s", (v) => expect(safeReturnPath(v)).toBeNull());
});
