/*
 * Best-effort secret redaction for imported documents. It catches the common
 * credential formats so they are not copied into the platform's data volume
 * and shown in the browser. It is not proof of absence: the stored document's
 * `redactions` count says when something was removed, and the original bytes
 * are only referenced by hash.
 */

const PATTERNS: Array<[string, RegExp]> = [
  ["aws-access-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/g],
  ["api-key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}\b/g],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["bearer", /\b(?<=Bearer\s{1,4})[A-Za-z0-9._~+\/=-]{16,}/g],
  ["url-credentials", /(?<=\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]{3,}(?=@)/gi],
];

// key = value / key: value with a secret-looking key; keeps the key, redacts the value.
// Placeholders such as <token>, ${VAR}, ***, "changeme" style values shorter than 8 chars are left alone.
// Matches DB_PASSWORD=..., AWS_SECRET_ACCESS_KEY: ..., "password": "...", token = '...'.
// Done as a linear scan: one regex over a long run of key characters (for example
// 512 KiB of underscores) tries every start position and is quadratic.
const KEY_TOKEN = /[A-Za-z0-9_-]+/g;
const SECRET_WORD = /password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key/i;
const SEPARATOR = /(["']?)([ \t]*[:=][ \t]*)(["']?)/y;
const BARE_VALUE = /[^\s"'<>$`{}]{8,}/y;
/** Whole-value placeholders left alone: <token>, ${VAR}, $VAR, {{ var }}, ***. */
const PLACEHOLDER = /^(?:<[^<>]*>|\$\{[^{}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\{\{[^{}]*\}\}|\*+)$/;

function redactAssignments(text: string): { text: string; count: number } {
  let out = "";
  let pos = 0;
  let count = 0;
  KEY_TOKEN.lastIndex = 0;
  for (let t = KEY_TOKEN.exec(text); t; t = KEY_TOKEN.exec(text)) {
    const keyEnd = t.index + t[0].length;
    // Tokens are maximal runs, so each one is tested once; the word test is linear in its length.
    if (!SECRET_WORD.test(t[0])) continue;
    SEPARATOR.lastIndex = keyEnd;
    const sep = SEPARATOR.exec(text);
    if (!sep) continue;
    const q = sep[3]!;
    const valueStart = keyEnd + sep[0].length;
    if (text.startsWith("[REDACTED:", valueStart)) {
      // An earlier pass already replaced this value. Skip only the placeholder (it ends at "]"),
      // so an adjacent assignment such as ";DB_PASSWORD=..." is still scanned.
      // Bounded search: placeholders are short, and an unbounded indexOf would be quadratic.
      const close = text.slice(valueStart, valueStart + 64).indexOf("]");
      if (close > 0) KEY_TOKEN.lastIndex = valueStart + close + 1;
      continue;
    }
    let valueEnd: number;
    if (q) {
      // Scan to the matching close quote of the same kind, honouring backslash escapes, so the other
      // quote character inside the value ("horse's") does not end it. Same line only.
      let close = -1;
      for (let i = valueStart; i < text.length && text[i] !== "\n"; i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === q) {
          close = i;
          break;
        }
      }
      if (close < 0) continue;
      const value = text.slice(valueStart, close);
      // Resume after a skipped value too: its contents must not be rescanned for every key inside it.
      if (value.length < 8 || PLACEHOLDER.test(value)) {
        KEY_TOKEN.lastIndex = close;
        continue;
      }
      valueEnd = close;
    } else {
      BARE_VALUE.lastIndex = valueStart;
      const v = BARE_VALUE.exec(text);
      if (!v) continue;
      valueEnd = valueStart + v[0].length;
    }
    // Resume after the value: the keys inside it must not re-scan the same text.
    KEY_TOKEN.lastIndex = valueEnd;
    out += `${text.slice(pos, valueStart)}[REDACTED:assignment]`;
    pos = valueEnd;
    count++;
  }
  return { text: out + text.slice(pos), count };
}

// JWTs (header.payload.signature, both first parts base64url JSON) are found by
// splitting maximal [A-Za-z0-9_.-] runs on dots. A single regex here is quadratic
// on inputs such as "eyJaaaaaaaa-" repeated, which offer a fresh start at every hyphen.
const JWT_RUN = /[A-Za-z0-9_.-]+/g;
const JWT_SEGMENT = /^eyJ[A-Za-z0-9_-]{8,}$/;

function redactJwts(text: string): { text: string; count: number } {
  let out = "";
  let pos = 0;
  let count = 0;
  JWT_RUN.lastIndex = 0;
  for (let m = JWT_RUN.exec(text); m; m = JWT_RUN.exec(text)) {
    if (!m[0].includes("eyJ")) continue;
    const parts = m[0].split(".");
    let offset = m.index;
    for (let i = 0; i + 2 < parts.length; offset += parts[i]!.length + 1, i++) {
      const head = parts[i]!;
      // The header starts at a word boundary: the start of the run or just after a hyphen.
      let j = 0;
      if (!head.startsWith("eyJ")) {
        const k = head.indexOf("-eyJ"); // the first boundary gives the longest header
        if (k < 0) continue;
        j = k + 1;
      }
      if (!JWT_SEGMENT.test(head.slice(j)) || !JWT_SEGMENT.test(parts[i + 1]!)) continue;
      const sig = /^[A-Za-z0-9_-]*[A-Za-z0-9_]/.exec(parts[i + 2]!)?.[0] ?? "";
      if (sig.length < 8) continue;
      const start = offset + j;
      const end = offset + head.length + 1 + parts[i + 1]!.length + 1 + sig.length;
      out += `${text.slice(pos, start)}[REDACTED:jwt]`;
      pos = end;
      count++;
      // Continue after the signature's part.
      offset += head.length + 1 + parts[i + 1]!.length + 1;
      i += 2;
    }
  }
  return { text: out + text.slice(pos), count };
}

/** Linear scan (a lazy regex over BEGIN...END is quadratic on many unterminated markers). */
function redactPrivateKeys(text: string): { text: string; count: number } {
  const BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
  const END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
  let out = "";
  let pos = 0;
  let count = 0;
  for (;;) {
    BEGIN.lastIndex = pos;
    const b = BEGIN.exec(text);
    if (!b) break;
    END.lastIndex = b.index;
    const e = END.exec(text);
    // Unterminated: redact to the end of the document, the safe direction.
    const stop = e ? e.index + e[0].length : text.length;
    out += `${text.slice(pos, b.index)}[REDACTED:private-key]`;
    count++;
    pos = stop;
    if (!e) break;
  }
  return { text: out + text.slice(pos), count };
}

export function redactSecrets(text: string): { text: string; count: number } {
  const pk = redactPrivateKeys(text);
  const jwt = redactJwts(pk.text);
  let count = pk.count + jwt.count;
  let out = jwt.text;
  for (const [kind, re] of PATTERNS) {
    out = out.replace(re, () => {
      count++;
      return `[REDACTED:${kind}]`;
    });
  }
  const asg = redactAssignments(out);
  count += asg.count;
  out = asg.text;
  return { text: out, count };
}
