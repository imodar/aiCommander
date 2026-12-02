import { SCOPE_READ, SCOPE_WRITE } from "./config";

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);

const SCOPE_TEXT: Record<string, string> = {
  [SCOPE_READ]: "Read your projects, sessions, conversations and project brain documents",
  [SCOPE_WRITE]: "Send advice and questions to your projects' agent sessions (marked as advice, never as your instructions), and ask you to approve account switches",
};

export interface ConsentView {
  action: string;
  consentId: string;
  csrf: string;
  clientName: string;
  clientId: string;
  redirectHost: string;
  scopes: string[];
  ownerName: string;
  writeAvailable: boolean;
}

/** Server-rendered consent page. Every interpolated value is escaped; the page loads no scripts. */
export function renderConsentPage(v: ConsentView): string {
  const items = v.scopes.map((s) => `<li>${escapeHtml(SCOPE_TEXT[s] ?? s)}</li>`).join("");
  const writeNote = v.scopes.includes(SCOPE_WRITE)
    ? ""
    : `<p class="muted">${v.writeAvailable ? "This client did not ask for write access." : "Write access is disabled on this server."}</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize access</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:24px 16px;background:#0f1115;color:#e7e9ee}main{max-width:480px;margin:0 auto}
.card{background:#181b22;border:1px solid #2a2f3a;border-radius:12px;padding:20px}h1{font-size:20px;margin:0 0 12px}.muted{color:#9aa3b2;font-size:14px}
code{background:#0f1115;padding:1px 4px;border-radius:4px;word-break:break-all}.row{display:flex;gap:12px;margin-top:20px}
button{flex:1;padding:12px;border-radius:8px;border:1px solid #2a2f3a;font-size:16px;cursor:pointer}.ok{background:#3b6cf6;color:#fff;border-color:#3b6cf6}.no{background:transparent;color:#e7e9ee}</style>
</head><body><main><div class="card">
<h1>Allow ${escapeHtml(v.clientName)} to access aiCommander?</h1>
<p class="muted">Signed in as ${escapeHtml(v.ownerName)}. After you approve, you will be sent back to <code>${escapeHtml(v.redirectHost)}</code>.</p>
<p>It will be able to:</p><ul>${items}</ul>${writeNote}
<p class="muted">Client id <code>${escapeHtml(v.clientId)}</code>. You can revoke access at any time.</p>
<form method="post" action="${escapeHtml(v.action)}">
<input type="hidden" name="consent_id" value="${escapeHtml(v.consentId)}"><input type="hidden" name="csrf" value="${escapeHtml(v.csrf)}">
<div class="row"><button class="no" type="submit" name="decision" value="deny">Deny</button><button class="ok" type="submit" name="decision" value="approve">Approve</button></div>
</form></div></main></body></html>`;
}
