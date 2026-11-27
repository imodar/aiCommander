import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sectionKey } from "../src/components/Shell";

describe("page transition key", () => {
  it("changes between workspaces but not within one", () => {
    expect(sectionKey("/p/prj_a/chat/ses_1")).toBe(sectionKey("/p/prj_a/chat/ses_2"));
    expect(sectionKey("/p/prj_a/brain")).toBe(sectionKey("/p/prj_a/brain/doc_1"));
    expect(sectionKey("/p/prj_a/chat")).not.toBe(sectionKey("/p/prj_a/ops"));
    expect(sectionKey("/p/prj_a/chat")).not.toBe(sectionKey("/p/prj_b/chat"));
    expect(sectionKey("/")).not.toBe(sectionKey("/infra"));
  });
});

describe("motion CSS", () => {
  const css = readFileSync(join(import.meta.dirname, "../src/styles.css"), "utf8");
  const motion = css.slice(css.indexOf("/* ---- Motion"));
  it("uses only duration and easing tokens, never literal timings", () => {
    const timings = motion.replace(/0\.01ms/g, "").match(/\b\d+(\.\d+)?m?s\b/g) ?? [];
    expect(timings).toEqual([]);
    expect(motion).toContain("var(--duration-surface-enter)");
    expect(motion).toContain("var(--ease-state-change)");
  });
  it("switches motion off under prefers-reduced-motion", () => {
    expect(motion).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*animation-duration: 0\.01ms !important/);
  });
});
