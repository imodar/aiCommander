import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/lib/markdown";

describe("renderMarkdown (untrusted project instructions)", () => {
  it("renders ordinary markdown", () => {
    const html = renderMarkdown("# Title\n\n- a\n- **b**\n\n`code`");
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<strong>b</strong>");
    expect(html).toContain("<code>code</code>");
  });

  it.each([
    "<script>alert(1)</script>",
    '<img src=x onerror="alert(1)">',
    "[x](javascript:alert(1))",
    "![x](https://tracker.example/p.png)",
    '<iframe src="https://x"></iframe>',
    "<a href='https://x' onclick='alert(1)'>x</a>",
    '<div style="background:url(https://x)">x</div>',
  ])("neutralises %s", (src) => {
    const host = document.createElement("div");
    host.innerHTML = renderMarkdown(src);
    expect(host.querySelectorAll("script, img, iframe, style, form, object, embed")).toHaveLength(0);
    for (const el of host.querySelectorAll("*")) {
      for (const attr of el.attributes) {
        expect(attr.name.startsWith("on")).toBe(false);
        expect(attr.name).not.toBe("style");
        expect(attr.value.toLowerCase()).not.toContain("javascript:");
      }
    }
  });

  it("opens external links safely", () => {
    const html = renderMarkdown("[docs](https://example.com)");
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).toContain('target="_blank"');
  });
});
