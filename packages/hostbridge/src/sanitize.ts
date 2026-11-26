/**
 * Log sanitizing, applied at the bridge before anything leaves the host.
 *
 * Redaction is best effort: it catches common credential shapes, not every
 * possible secret. That is why container logs are disabled by default and
 * must be enabled by the operator (config `logsEnabled`).
 */

const MAX_LINE = 4000;
/**
 * Input is bounded before any regex runs. Every rule below is also written so
 * matching is linear in the input: each pattern can only start at a token
 * boundary (negative lookbehind) and every repetition has an upper bound, so
 * adversarial lines cannot cause catastrophic backtracking.
 */
const MAX_INPUT = 8192;

// ANSI CSI/OSC/ESC sequences, then C0 controls except tab, DEL and C1.
const ANSI = /\x1b\[[0-?]{0,32}[ -/]{0,8}[@-~]|\x1b\][^\x07\x1b]{0,512}(?:\x07|\x1b\\)|\x1b[@-_]/g;
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f-\x9f]/g;

/** Key names whose value is treated as secret in `key=value` / `key: value`. */
const SECRET_KEY = /pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth|session[_-]?id|cookie|dsn/i;

type Rule = { re: RegExp; replace: string | ((...m: string[]) => string | null) };

const RULES: Rule[] = [
  { re: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g, replace: "[REDACTED:private-key]" },
  { re: /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@:]{1,256}:[^\s/@]{1,256}@/gi, replace: (_m, scheme) => `${scheme}[REDACTED]@` },
  { re: /(?<![a-z0-9])(bearer|basic|token)\s{1,8}[A-Za-z0-9._~+/=-]{8,1024}/gi, replace: (_m, kind) => `${kind} [REDACTED]` },
  { re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,2048}\.[A-Za-z0-9_-]{5,2048}\.[A-Za-z0-9_-]{5,2048}/g, replace: "[REDACTED:jwt]" },
  { re: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{10,512}/g, replace: "[REDACTED:key]" },
  { re: /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,512}/g, replace: "[REDACTED:key]" },
  { re: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{30,255}|github_pat_[A-Za-z0-9_]{30,255})/g, replace: "[REDACTED:key]" },
  { re: /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g, replace: "[REDACTED:key]" },
  { re: /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,255}/g, replace: "[REDACTED:key]" },
  {
    // key=value, key: value, "key":"value". The key is one bounded token; its
    // name is checked separately so the regex itself never backtracks into it.
    re: /(?<![A-Za-z0-9_.-])((["']?)([A-Za-z0-9_.-]{1,64})\2\s{0,4}[:=]\s{0,4})("[^"\n]{0,512}"|'[^'\n]{0,512}'|[^\s,;&}"']{1,512})/g,
    replace: (_m, prefix, _q, key) => (SECRET_KEY.test(key!) ? `${prefix}[REDACTED]` : null),
  },
];

export type SanitizeResult = { text: string; redactions: number };

export function sanitizeLogText(input: string): SanitizeResult {
  let bounded = input;
  if (bounded.length > MAX_INPUT) {
    // Drop the last, possibly cut-off token so half a secret cannot slip past a rule.
    bounded = bounded.slice(0, MAX_INPUT);
    const cut = Math.max(bounded.lastIndexOf(" "), bounded.lastIndexOf("\t"), bounded.lastIndexOf("\n"));
    bounded = cut > 0 ? bounded.slice(0, cut) : "";
  }
  let text = bounded.replace(ANSI, "").replace(/\r?\n$/, "").replace(CONTROL, " ");
  let redactions = 0;
  for (const rule of RULES) {
    text = text.replace(rule.re, (...m: string[]) => {
      const out = typeof rule.replace === "string" ? rule.replace : rule.replace(...m);
      if (out === null) return m[0]!;
      redactions++;
      return out;
    });
  }
  if (text.length > MAX_LINE || bounded.length < input.length) text = `${text.slice(0, MAX_LINE)}…[truncated]`;
  return { text, redactions };
}

/** For short strings from Docker metadata (names, status text, image refs). */
export function sanitizeShort(input: unknown, max: number): string {
  if (typeof input !== "string") return "";
  const s = input.replace(ANSI, "").replace(CONTROL, " ");
  return s.length > max ? s.slice(0, max) : s;
}
