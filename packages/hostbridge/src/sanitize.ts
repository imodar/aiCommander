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

type Rule = { re: RegExp; replace: string | ((...m: string[]) => string) };

// Token-shaped secrets. Trailing runs are unbounded on purpose: nothing follows
// them, so they cannot backtrack, and a longer-than-expected secret is still
// redacted in full. Mid-pattern repetitions are bounded by MAX_INPUT.
const RULES: Rule[] = [
  { re: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g, replace: "[REDACTED:private-key]" },
  { re: /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@:]{1,8192}:[^\s/@]{1,8192}@/gi, replace: (_m, scheme) => `${scheme}[REDACTED]@` },
  { re: /(?<![a-z0-9])(bearer|basic|token)\s{1,8}[A-Za-z0-9._~+/=-]{8,}/gi, replace: (_m, kind) => `${kind} [REDACTED]` },
  { re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,8192}\.[A-Za-z0-9_-]{5,8192}\.[A-Za-z0-9_-]{5,}/g, replace: "[REDACTED:jwt]" },
  { re: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{10,}/g, replace: "[REDACTED:key]" },
  { re: /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g, replace: "[REDACTED:key]" },
  { re: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g, replace: "[REDACTED:key]" },
  { re: /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g, replace: "[REDACTED:key]" },
  { re: /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/g, replace: "[REDACTED:key]" },
];

/**
 * `key=value`, `key: value`, `"key":"value"` assignments. Only the key and
 * separator are matched by the regex; the value is found by a plain scan.
 * - Secret-looking key: the WHOLE value is redacted, whatever its length.
 * - Any other key: scanning resumes right after the separator, so an
 *   assignment embedded in that value (e.g. `"msg":"password=x"`) is still
 *   found. Each character is visited a bounded number of times: linear.
 */
const ASSIGN_KEY = /(?<![A-Za-z0-9_.-])(["']?)([A-Za-z0-9_.-]{1,256})\1\s{0,4}[:=]\s{0,4}/g;
const VALUE_END = /[\s,;&}"']/;

function redactAssignments(text: string): { text: string; redactions: number } {
  let out = "";
  let copied = 0;
  let redactions = 0;
  ASSIGN_KEY.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ASSIGN_KEY.exec(text)) !== null) {
    const valueStart = ASSIGN_KEY.lastIndex;
    if (!SECRET_KEY.test(m[2]!)) continue; // resume scanning inside the value
    let valueEnd: number;
    let q = text[valueStart];
    // An escaped quote opener (`password=\"x\"` inside a JSON string) closes at the next escaped quote.
    const escapedOpen = q === "\\" && (text[valueStart + 1] === '"' || text[valueStart + 1] === "'");
    if (escapedOpen) {
      q = text[valueStart + 1]!;
      const close = text.indexOf(`\\${q}`, valueStart + 2);
      valueEnd = close === -1 ? text.length : close + 2;
      out += text.slice(copied, valueStart) + `\\${q}[REDACTED]\\${q}`;
      copied = valueEnd;
      redactions++;
      ASSIGN_KEY.lastIndex = valueEnd;
      continue;
    }
    if (q === '"' || q === "'") {
      // Escape-aware: a backslash escapes the next character, so `"a\"b"` is one value.
      // Unterminated quote: treat the rest of the line as the value.
      valueEnd = text.length;
      for (let i = valueStart + 1; i < text.length; i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === q) {
          valueEnd = i + 1;
          break;
        }
      }
    } else {
      valueEnd = valueStart;
      while (valueEnd < text.length && !VALUE_END.test(text[valueEnd]!)) valueEnd++;
    }
    if (valueEnd === valueStart) continue; // empty value, nothing to hide
    out += text.slice(copied, valueStart) + (q === '"' || q === "'" ? `${q}[REDACTED]${q}` : "[REDACTED]");
    copied = valueEnd;
    redactions++;
    ASSIGN_KEY.lastIndex = valueEnd;
  }
  return { text: out + text.slice(copied), redactions };
}

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/;

/**
 * Private keys span lines, and logs are sanitized line by line, so the key body would pass.
 * This runs over a stream's lines in order first: lines between BEGIN and END are replaced
 * whole. An END with no BEGIN before it (the tail cut the start off) redacts every earlier
 * line of that stream, the safe direction. An unterminated BEGIN redacts to the end.
 */
export function redactPemBlocks<T extends { stream: string; text: string }>(lines: T[]): { lines: T[]; redactions: number } {
  const open = new Map<string, boolean>();
  const seenBegin = new Set<string>();
  const out = lines.map((l) => ({ ...l }));
  let redactions = 0;
  const KEY = "[REDACTED:private-key]";
  for (let i = 0; i < out.length; i++) {
    const l = out[i]!;
    if (open.get(l.stream)) {
      const e = PEM_END.exec(l.text);
      if (e) {
        l.text = KEY + l.text.slice(e.index + e[0].length);
        open.set(l.stream, false);
      } else l.text = KEY;
      continue;
    }
    const b = PEM_BEGIN.exec(l.text);
    const e = PEM_END.exec(l.text);
    if (b && (!e || e.index < b.index)) {
      // Same-line BEGIN...END is left to sanitizeLogText; this is a BEGIN that continues below.
      if (e && e.index < b.index && !seenBegin.has(l.stream)) {
        for (let j = 0; j < i; j++) if (out[j]!.stream === l.stream) out[j]!.text = KEY;
      }
      l.text = l.text.slice(0, b.index) + KEY;
      open.set(l.stream, true);
      seenBegin.add(l.stream);
      redactions++;
    } else if (b) {
      seenBegin.add(l.stream);
    } else if (e && !seenBegin.has(l.stream)) {
      for (let j = 0; j < i; j++) if (out[j]!.stream === l.stream) out[j]!.text = KEY;
      l.text = KEY + l.text.slice(e.index + e[0].length);
      seenBegin.add(l.stream);
      redactions++;
    }
  }
  return { lines: out, redactions };
}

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
      redactions++;
      return typeof rule.replace === "string" ? rule.replace : rule.replace(...m);
    });
  }
  const a = redactAssignments(text);
  text = a.text;
  redactions += a.redactions;
  if (text.length > MAX_LINE || bounded.length < input.length) text = `${text.slice(0, MAX_LINE)}…[truncated]`;
  return { text, redactions };
}

/** For short strings from Docker metadata (names, status text, image refs). */
export function sanitizeShort(input: unknown, max: number): string {
  if (typeof input !== "string") return "";
  const s = input.replace(ANSI, "").replace(CONTROL, " ");
  return s.length > max ? s.slice(0, max) : s;
}
