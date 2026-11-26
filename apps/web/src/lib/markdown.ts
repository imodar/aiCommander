import DOMPurify from "dompurify";
import { marked } from "marked";

/**
 * Render untrusted Markdown (imported project instructions) to safe HTML.
 * Raw HTML in the source is escaped, then the output is sanitized with a
 * strict allowlist: no scripts, styles, iframes, forms, event handlers or
 * non-http(s)/mailto links. Images are dropped (no remote fetches).
 */
const renderer = new marked.Renderer();

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A" && node.getAttribute("href") && !node.getAttribute("href")!.startsWith("#")) {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer nofollow");
  }
  if (node.tagName === "INPUT") node.setAttribute("disabled", "");
});
renderer.html = ({ text }) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function renderMarkdown(src: string): string {
  const html = marked.parse(src, { async: false, gfm: true, breaks: false, renderer }) as string;
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ["h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "ul", "ol", "li", "blockquote", "pre", "code", "em", "strong", "del", "a", "table", "thead", "tbody", "tr", "th", "td", "input"],
    ALLOWED_ATTR: ["href", "title", "type", "checked", "disabled", "align", "target", "rel"],
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|#)/i,
    FORBID_TAGS: ["img", "style", "script", "iframe", "form"],
  });
}
