/*
 * Best-effort secret redaction for imported documents. It catches the common
 * credential formats so they are not copied into the platform's data volume
 * and shown in the browser. It is not proof of absence: the stored document's
 * `redactions` count says when something was removed, and the original bytes
 * are only referenced by hash.
 */

const PATTERNS: Array<[string, RegExp]> = [
  ["private-key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g],
  ["aws-access-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/g],
  ["api-key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}\b/g],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ["url-credentials", /(?<=\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]{3,}(?=@)/gi],
];

// key = value / key: value with a secret-looking key; keeps the key, redacts the value.
// Placeholders such as <token>, ${VAR}, ***, "changeme" style values shorter than 8 chars are left alone.
const ASSIGNMENT = /\b((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)[A-Za-z0-9_]*)(\s*[:=]\s*)(["']?)([^\s"'<>$`{}]{8,})\3/gi;

export function redactSecrets(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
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
