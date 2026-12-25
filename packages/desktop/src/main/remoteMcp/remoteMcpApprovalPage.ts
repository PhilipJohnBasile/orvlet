import { escapeHtml } from "./remoteMcpHttp.js";
import type { RemoteMcpPendingApproval } from "./remoteMcpOAuth.js";

export const APPROVAL_CSS = `body{font:15px/1.45 -apple-system,system-ui,sans-serif;margin:0;background:#f6f6f4;color:#1d1d1b}
main{max-width:34rem;margin:0 auto;padding:24px 16px}
h1{font-size:20px;margin:0 0 12px}
.card{background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px;margin:12px 0}
.mono{font-family:ui-monospace,Menlo,monospace;word-break:break-all}
label{display:block;margin:12px 0 4px}
input{font:inherit;padding:8px;width:100%;box-sizing:border-box;border:1px solid #bbb;border-radius:6px}
.row{display:flex;gap:8px;margin-top:16px}
button{font:inherit;padding:8px 16px;border-radius:6px;border:1px solid #999;background:#fff}
button.primary{background:#1d1d1b;color:#fff;border-color:#1d1d1b}
.note{color:#555;font-size:13px}
.error{color:#a40000}
@media (prefers-color-scheme:dark){body{background:#161615;color:#ececea}.card{background:#222220;border-color:#3a3a38}input,button{background:#2a2a28;color:#ececea;border-color:#555}button.primary{background:#ececea;color:#161615}.note{color:#aaa}.error{color:#ff8a80}}`;

/**
 * The approval page's script: if this browser is a paired remote-control device, its token is sent
 * as a bearer header (a session with access:write approves); otherwise the typed pairing code is.
 */
export const APPROVAL_JS = `(() => {
  "use strict";
  const main = document.querySelector("main[data-request-id]");
  if (!main) return;
  const requestId = main.getAttribute("data-request-id");
  const message = document.getElementById("message");
  const codeInput = document.getElementById("code");
  let token = null;
  try { token = localStorage.getItem("orvlet-remote-control-token"); } catch {}
  if (token) {
    const session = document.getElementById("session");
    if (session) session.hidden = false;
  }
  const answer = async (decision) => {
    if (decision === "approve" && !token && !(codeInput && codeInput.value.trim())) {
      message.textContent = "Enter a fresh pairing code from Settings → Remote control → Pair a device.";
      return;
    }
    for (const button of document.querySelectorAll("button")) button.disabled = true;
    message.textContent = "";
    const headers = { "Content-Type": "application/json" };
    const code = codeInput ? codeInput.value.trim() : "";
    if (decision === "approve" && !code && token) headers.Authorization = "Bearer " + token;
    try {
      const response = await fetch("/oauth/approve", { method: "POST", headers, credentials: "omit", body: JSON.stringify({ requestId, decision, pairingCode: code || undefined }) });
      const body = await response.json().catch(() => ({}));
      if (typeof body.redirectTo === "string") { window.location.assign(body.redirectTo); return; }
      message.textContent = typeof body.error_description === "string" ? body.error_description : "Orvlet could not record the answer.";
    } catch {
      message.textContent = "Orvlet could not be reached.";
    }
  };
  document.getElementById("approve").addEventListener("click", () => void answer("approve"));
  document.getElementById("deny").addEventListener("click", () => void answer("deny"));
})();
`;

export function approvalPage(pending: RemoteMcpPendingApproval): string {
  const name = escapeHtml(pending.client.clientName);
  const origin = escapeHtml(pending.returnOrigin);
  const redirect = escapeHtml(pending.redirectUri);
  const requestId = escapeHtml(pending.requestId);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approve MCP client</title><link rel="stylesheet" href="/oauth/approve.css"></head>
<body><main data-request-id="${requestId}">
<h1>Allow an MCP client to use Orvlet?</h1>
<div class="card">
<p>An app that calls itself <strong>“${name}”</strong> wants read-only MCP access to Orvlet on this Mac.</p>
<p>Its access returns to <strong class="mono" data-testid="return-origin">${origin}</strong></p>
<p class="note">Full return address: <span class="mono" data-testid="redirect-uri">${redirect}</span></p>
<p class="note">The name is reported by the app itself and is not verified. Approve only if you started this connection. The approval lasts 30 days; revoke it any time in Settings → Remote control.</p>
</div>
<div class="card">
<p id="session" hidden>This browser is paired with Orvlet. If its permissions include access management and task reading (access:write and orchestration:read), Approve works without a code.</p>
<label for="code">Pairing code (Settings → Remote control → Pair a device)</label>
<input id="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="16">
<div class="row"><button id="approve" class="primary" type="button">Approve</button><button id="deny" type="button">Deny</button></div>
<p id="message" class="error" role="alert"></p>
</div>
</main><script src="/oauth/approve.js"></script></body></html>`;
}

export function errorPage(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>MCP client not approved</title><link rel="stylesheet" href="/oauth/approve.css"></head><body><main><h1>This MCP connection cannot continue</h1><div class="card"><p class="error">${escapeHtml(message)}</p></div></main></body></html>`;
}
