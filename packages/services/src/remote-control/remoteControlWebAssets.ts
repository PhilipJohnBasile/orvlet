// Static files of the phone page (specs/remote-control.md, "Phone page"): no third-party code, no
// remote fonts, no inline script or style (the page's policy allows only 'self').
import { REMOTE_CONTROL_APP_JS } from "./remoteControlWebScript.js";
import { REMOTE_CONTROL_EXTRAS_JS } from "./remoteControlExtrasScript.js";
import { REMOTE_CONTROL_ADVANCED_JS } from "./remoteControlAdvancedScript.js";

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#1a1a19">
<title>Orvlet remote control</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="apple-touch-icon" href="/icon.svg">
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
<script src="/extras.js" defer></script>
</head>
<body>
<div id="app" class="app"><p class="muted">Loading…</p></div>
<noscript>Remote control needs JavaScript.</noscript>
</body>
</html>
`;

const APP_CSS = `:root {
  color-scheme: light dark;
  --bg: #f7f7f5; --surface: #ffffff; --text: #1a1a19; --muted: #6b6b66; --border: #e3e3de;
  --primary: #1a1a19; --primary-text: #ffffff; --danger: #b42318; --warn-bg: #fff4e5; --warn-text: #7a4100;
  --approval: #b54708; --running: #175cd3; --failed: #b42318; --done: #067647;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #161615; --surface: #1f1f1e; --text: #ececea; --muted: #a3a39e; --border: #33332f;
    --primary: #ececea; --primary-text: #161615; --danger: #f97066; --warn-bg: #3a2a12; --warn-text: #fdb022;
    --approval: #fdb022; --running: #84adff; --failed: #f97066; --done: #47cd89;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--text); }
body { font-size: 16px; line-height: 1.45; -webkit-text-size-adjust: 100%; }
.app { max-width: 720px; margin: 0 auto; padding: 0 16px calc(24px + env(safe-area-inset-bottom)); }
.bar { position: sticky; top: 0; z-index: 1; display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 8px;
  padding: calc(10px + env(safe-area-inset-top)) 0 10px; background: var(--bg); border-bottom: 1px solid var(--border); }
.bar h1 { margin: 0; font-size: 17px; font-weight: 600; text-align: center; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 60vw; }
.bar > :last-child { justify-self: end; }
.brand { font-weight: 600; }
h2 { font-size: 13px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; margin: 20px 0 8px; }
.card h2 { text-transform: none; letter-spacing: 0; font-size: 16px; color: var(--text); margin-top: 0; }
button { font: inherit; border-radius: 10px; border: 1px solid var(--border); padding: 10px 14px; min-height: 44px; background: var(--surface); color: var(--text); }
button:disabled { opacity: .5; }
button.primary { background: var(--primary); color: var(--primary-text); border-color: var(--primary); font-weight: 600; }
button.danger { color: var(--danger); border-color: var(--danger); background: transparent; font-weight: 600; }
button.link { border: 0; background: transparent; padding: 8px 0; min-height: 44px; color: var(--running); }
button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible { outline: 2px solid var(--running); outline-offset: 2px; }
input, textarea, select { width: 100%; font: inherit; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border); background: var(--surface); color: var(--text); margin: 4px 0 12px; }
label { font-size: 14px; color: var(--muted); }
.project-icon { display: block; width: 32px; height: 32px; border-radius: 8px; object-fit: cover; margin: 8px 0; }
.project-icon[hidden] { display: none; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 16px; margin: 16px 0; }
.card button { width: 100%; }
.row { display: flex; gap: 8px; margin: 12px 0; }
.row button { flex: 1; }
p { overflow-wrap: anywhere; }
.muted { color: var(--muted); }
.small { font-size: 13px; }
.notice { background: var(--warn-bg); color: var(--warn-text); border-radius: 10px; padding: 8px 12px; }
.notice:empty { display: none; }
.tasks { list-style: none; margin: 0; padding: 0; }
.tasks li + li { margin-top: 8px; }
.task { width: 100%; text-align: left; display: flex; flex-direction: column; gap: 4px; }
.title { font-weight: 600; overflow-wrap: anywhere; }
.meta { font-size: 13px; color: var(--muted); }
.status { font-weight: 600; }
.status-approval, .status-question { color: var(--approval); }
.status-running { color: var(--running); }
.status-failed { color: var(--failed); }
.status-done { color: var(--done); }
.transcript { list-style: none; margin: 12px 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
.transcript .user { align-self: flex-end; max-width: 88%; }
.transcript .user .bubble { background: var(--surface); border: 1px solid var(--border); border-radius: 14px 14px 4px 14px; padding: 10px 12px; }
.transcript .assistant .bubble { padding: 2px 0; }
.bubble { white-space: pre-wrap; overflow-wrap: anywhere; }
.tool { font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
.tool-name { font-weight: 600; margin-right: 6px; }
.controls { margin: 8px 0; }
.controls input[type=search] { margin-bottom: 8px; }
.chips { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 8px; }
.chip { min-height: 36px; padding: 6px 12px; border-radius: 999px; }
.chip[aria-pressed="true"] { background: var(--primary); color: var(--primary-text); border-color: var(--primary); font-weight: 600; }
ul.plain { list-style: none; margin: 0; padding: 0; font-size: 14px; }
ul.plain li { padding: 2px 0; overflow-wrap: anywhere; }
.overview h2 { margin-bottom: 4px; }
.pending-reply p { margin: 4px 0; }
.detail-title { margin: 12px 0 0; font-size: 18px; color: var(--text); text-transform: none; letter-spacing: 0; }
@media (min-width: 900px) {
  .app.wide { max-width: 1280px; }
  .panes { display: grid; grid-template-columns: minmax(300px, 380px) minmax(0, 1fr); gap: 24px; align-items: start; }
  .panes .list-pane { max-height: calc(100vh - 80px); overflow-y: auto; position: sticky; top: 64px; }
  .panes .detail-pane { border-left: 1px solid var(--border); padding-left: 24px; min-height: 50vh; }
}
.row.wrap { flex-wrap: wrap; }
.dictate { display: flex; align-items: center; gap: 8px; margin: -4px 0 12px; flex-wrap: wrap; }
.dictate-btn { min-height: 44px; padding: 8px 14px; border-radius: 999px; touch-action: none; -webkit-touch-callout: none; user-select: none; -webkit-user-select: none; }
.dictate-btn[aria-pressed="true"] { background: var(--danger); color: var(--primary-text); border-color: var(--danger); }
.dictate-meter { display: inline-block; width: 72px; height: 8px; border-radius: 4px; background: var(--border); overflow: hidden; }
.dictate-meter i { display: block; height: 100%; width: 0; background: var(--done); }
.stream-image { display: block; max-width: 100%; max-height: 70vh; margin: 8px auto; border-radius: 12px; border: 1px solid var(--border); background: var(--surface); }
#browser-tabs, #browser-tab-watch { min-width: 0; }
#browser-tab-frame { display: block; width: 100%; max-width: calc(100vw - 64px); height: auto; border-radius: 8px; border: 1px solid var(--border); }
.stream-canvas, .stream-video { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.table-wrap { overflow-x: auto; } table { border-collapse: collapse; font-size: 13px; } th, td { border: 1px solid var(--border); padding: 4px 8px; text-align: left; white-space: nowrap; }
.terminal { min-height: 40vh; max-height: 60vh; overflow: auto; background: #111; color: #eee; }
.diff-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; font-size: 13px; }
.diff-line code { white-space: pre-wrap; overflow-wrap: anywhere; flex: 1; }
.diff-add { background: rgba(71, 205, 137, .12); } .diff-del { background: rgba(249, 112, 102, .12); }
.word-add { background: rgba(71, 205, 137, .45); } .word-del { background: rgba(249, 112, 102, .45); text-decoration: line-through; }
.diff-gutter { min-height: 28px; min-width: 40px; padding: 0 6px; font-size: 12px; }
.review-comment { flex-basis: 100%; background: var(--warn-bg); color: var(--warn-text); border-radius: 8px; padding: 6px 10px; }
.setting { display: flex; justify-content: space-between; align-items: center; gap: 12px; } .setting input[type=text], .setting select, .setting input:not([type=checkbox]) { max-width: 55%; margin: 4px 0; }
.diag-error { color: var(--failed); } .diag-warn { color: var(--approval); }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--bg); border-radius: 8px; padding: 8px; margin: 8px 0; }
`;

// Installable page (specs/remote-control.md, "Installable page"): a manifest, one SVG icon, two shortcuts that only
// open a screen, and a GET share target that prefills New task without sending. The service worker below only keeps
// the page itself (never an API answer) so a restart of the page works without a connection.
const MANIFEST = JSON.stringify({
  name: "Orvlet remote control",
  short_name: "Orvlet",
  description: "Look at and steer tasks running on your Mac.",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#161615",
  theme_color: "#1a1a19",
  icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
  shortcuts: [
    { name: "New task", short_name: "New task", url: "/#/new", icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }] },
    { name: "Tasks", short_name: "Tasks", url: "/#/tasks", icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }] },
  ],
  share_target: { action: "/", method: "GET", enctype: "application/x-www-form-urlencoded", params: { title: "title", text: "text", url: "url" } },
});

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="#1a1a19"/><circle cx="256" cy="256" r="120" fill="none" stroke="#ececea" stroke-width="40"/><circle cx="256" cy="256" r="36" fill="#ececea"/></svg>`;

// App shell (specs/remote-control.md, "Offline pull requests"): network first so an update on the Mac arrives as soon as the
// phone reaches it, the saved copy only when it cannot. Only these five same-origin GET files are kept; /api/ is never
// touched, so no answer from the Mac, token or pull request text is stored here (those live in the page's local storage).
const SERVICE_WORKER_JS = `const CACHE = "orvlet-rc-shell-v1";
const SHELL = ["/", "/app.js", "/app.css", "/manifest.webmanifest", "/icon.svg"];
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || !SHELL.includes(url.pathname)) return;
  event.respondWith(fetch(request).then((response) => {
    if (response.ok) { const copy = response.clone(); event.waitUntil(caches.open(CACHE).then((cache) => cache.put(url.pathname, copy))); }
    return response;
  }).catch(() => caches.match(url.pathname).then((saved) => saved || Response.error())));
});
`;

export interface RemoteControlWebAsset {
  body: string;
  contentType: string;
}

export const REMOTE_CONTROL_WEB_ASSETS: Readonly<Record<string, RemoteControlWebAsset>> = {
  "/": { body: INDEX_HTML, contentType: "text/html; charset=utf-8" },
  "/app.js": { body: REMOTE_CONTROL_APP_JS, contentType: "text/javascript; charset=utf-8" },
  "/advanced.js": { body: REMOTE_CONTROL_ADVANCED_JS, contentType: "text/javascript; charset=utf-8" },
  "/extras.js": { body: REMOTE_CONTROL_EXTRAS_JS, contentType: "text/javascript; charset=utf-8" },
  "/app.css": { body: APP_CSS, contentType: "text/css; charset=utf-8" },
  "/manifest.webmanifest": { body: MANIFEST, contentType: "application/manifest+json; charset=utf-8" },
  "/icon.svg": { body: ICON_SVG, contentType: "image/svg+xml; charset=utf-8" },
  "/sw.js": { body: SERVICE_WORKER_JS, contentType: "text/javascript; charset=utf-8" },
};
