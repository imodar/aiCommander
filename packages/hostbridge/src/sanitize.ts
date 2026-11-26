/**
 * Log sanitizing, applied at the bridge before anything leaves the host.
 *
 * Redaction is best effort: it catches common credential shapes, not every
 * possible secret. That is why container logs are disabled by default and
 * must be enabled by the operator (config `logsEnabled`).
 */

const MAX_LINE = 4000;

// ANSI CSI/OSC/ESC sequences, then C0 controls except tab, DEL and C1.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f-\x9f]/g;

type Rule = { re: RegExp; replace: string | ((...m: string[]) => string) };

const RULES: Rule[] = [
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, replace: "[REDACTED:private-key]" },
  { re: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, replace: (_m, scheme) => `${scheme}[REDACTED]@` },
  { re: /\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, replace: (_m, kind) => `${kind} [REDACTED]` },
  { re: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, replace: "[REDACTED:jwt]" },
  { re: /\bsk-ant-[A-Za-z0-9_-]{10,}/g, replace: "[REDACTED:key]" },
  { re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g, replace: "[REDACTED:key]" },
  { re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g, replace: "[REDACTED:key]" },
  { re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replace: "[REDACTED:key]" },
  { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, replace: "[REDACTED:key]" },
  {
    // key=value, key: value, "key":"value" where the key name looks secret.
    re: /(["']?[A-Za-z0-9_.-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth|session[_-]?id|cookie|dsn)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi,
    replace: (_m, key) => `${key}[REDACTED]`,
  },
];

export type SanitizeResult = { text: string; redactions: number };

export function sanitizeLogText(input: string): SanitizeResult {
  let text = input.replace(ANSI, "").replace(/\r?\n$/, "").replace(CONTROL, " ");
  let redactions = 0;
  for (const rule of RULES) {
    text = text.replace(rule.re, (...m: string[]) => {
      redactions++;
      return typeof rule.replace === "string" ? rule.replace : rule.replace(...m);
    });
  }
  if (text.length > MAX_LINE) text = `${text.slice(0, MAX_LINE)}…[truncated]`;
  return { text, redactions };
}

/** For short strings from Docker metadata (names, status text, image refs). */
export function sanitizeShort(input: unknown, max: number): string {
  if (typeof input !== "string") return "";
  const s = input.replace(ANSI, "").replace(CONTROL, " ");
  return s.length > max ? s.slice(0, max) : s;
}
