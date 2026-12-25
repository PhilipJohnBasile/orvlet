// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// The sandboxed frame document of the embedded chat UI (specs/embedded-chat-ui.md, "Browser
// isolation"). Serve `embedFrameDocument()` with the `EMBED_FRAME_CSP` header, `EMBED_FRAME_CSS`
// at the style URL, and the package's `chat-ui` module at the script URL, all from your own origin.

/** The response header for the frame document. `sandbox` gives the frame an opaque origin. */
export const EMBED_FRAME_CSP = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src data:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/**
 * Headers for the chat UI module. The frame's opaque origin loads module scripts in CORS mode, so
 * the public, data-free script must allow any origin; it carries no credentials or user data.
 */
export const EMBED_SCRIPT_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/javascript; charset=utf-8",
  "access-control-allow-origin": "*",
  "x-content-type-options": "nosniff",
});

function escapeAttribute(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

/** The frame's HTML. URLs are relative to the frame document or absolute paths on your origin. */
export function embedFrameDocument(options: { scriptUrl: string; styleUrl: string; title?: string }): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeAttribute(options.title ?? "Agent conversation")}</title>`,
    `<link rel="stylesheet" href="${escapeAttribute(options.styleUrl)}">`,
    `<script type="module" src="${escapeAttribute(options.scriptUrl)}"></script>`,
    "</head>",
    '<body data-orvlet-chat><main class="chat" aria-live="polite"></main></body>',
    "</html>",
  ].join("\n");
}

export const EMBED_FRAME_CSS = `
:root { color-scheme: light dark; --bg: #ffffff; --fg: #1d1d1f; --muted: #6e6e73; --line: #d2d2d7; --accent: #2f6fde; --soft: #f2f2f5; --warn: #fff6e5; }
@media (prefers-color-scheme: dark) { :root { --bg: #1c1c1e; --fg: #f2f2f7; --muted: #a1a1a6; --line: #3a3a3c; --accent: #6ea0ff; --soft: #2c2c2e; --warn: #3a3020; } }
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; background: var(--bg); color: var(--fg); font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
.chat { display: flex; flex-direction: column; height: 100%; }
.bar { display: flex; gap: 8px; align-items: center; padding: 8px 12px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.bar .status { color: var(--muted); margin-left: auto; font-size: 12px; }
.log { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
.msg { padding: 8px 10px; border-radius: 10px; white-space: pre-wrap; overflow-wrap: anywhere; max-width: 90%; }
.msg.user { align-self: flex-end; background: var(--accent); color: #fff; }
.msg.assistant { align-self: flex-start; background: var(--soft); }
.msg.thought { align-self: flex-start; color: var(--muted); font-style: italic; }
.card { border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; }
.card.approval { background: var(--warn); }
.card .head { font-weight: 600; }
.card .meta { color: var(--muted); font-size: 12px; }
.card pre { margin: 6px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; max-height: 160px; overflow-y: auto; }
.card .actions { display: flex; gap: 8px; margin-top: 8px; }
.notice { color: var(--muted); font-size: 12px; align-self: center; }
.composer { border-top: 1px solid var(--line); padding: 8px 12px; display: flex; flex-direction: column; gap: 6px; }
.composer textarea { width: 100%; min-height: 56px; resize: vertical; font: inherit; color: inherit; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 6px 8px; }
.composer .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.composer .chips { display: flex; gap: 6px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
button, select { font: inherit; color: inherit; background: var(--soft); border: 1px solid var(--line); border-radius: 8px; padding: 4px 10px; }
button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
button:disabled { opacity: 0.5; }
.hidden { display: none; }
`;
