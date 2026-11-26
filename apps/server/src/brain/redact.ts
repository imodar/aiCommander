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
const ASSIGNMENT = /(?<![A-Za-z0-9])([A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_]*["']?)([ \t]*[:=][ \t]*)(["']?)([^\s"'<>$`{}]{8,}|(?<=["'])[^"'\n<>$`{}]{8,200}(?=["']))\3/gi;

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
  out = out.replace(ASSIGNMENT, (whole, key: string, sep: string, q: string, value: string) => {
    if (value.startsWith("[REDACTED:")) return whole;
    count++;
    return `${key}${sep}${q}[REDACTED:assignment]${q}`;
  });
  return { text: out, count };
}
