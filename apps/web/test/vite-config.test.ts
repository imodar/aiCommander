import { describe, expect, it } from "vitest";
import config from "../vite.config";

describe("dev and preview proxy", () => {
  it.each(["server", "preview"] as const)("%s forwards /api and the MCP discovery path to the backend", (k) => {
    const proxy = config[k]?.proxy ?? {};
    expect(Object.keys(proxy)).toEqual(expect.arrayContaining(["/api", "/.well-known"]));
  });
});
