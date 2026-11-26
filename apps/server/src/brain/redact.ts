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
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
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
const QUOTED_VALUE = /[^"'\n<>$`{}]{8,}/y;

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
    const re = q ? QUOTED_VALUE : BARE_VALUE;
    re.lastIndex = valueStart;
    const v = re.exec(text);
    if (!v) continue;
    const valueEnd = valueStart + v[0].length;
    if (q && text[valueEnd] !== q) continue;
    if (v[0].startsWith("[REDACTED:")) continue;
    out += `${text.slice(pos, valueStart)}[REDACTED:assignment]`;
    pos = valueEnd;
    count++;
    KEY_TOKEN.lastIndex = valueEnd;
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
  let count = pk.count;
  let out = pk.text;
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
