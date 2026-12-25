// The guest page of a sharing session (specs/collab.md, "Guest page"): static HTML, CSS and a
// dependency-free script, no inline script or style, no remote fonts. Everything from the host is
// inserted with textContent, never as HTML. The guest token lives only in this page's memory and in
// session storage, and is sent only in the Authorization header.

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>Orvlet shared task</title>
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body>
<div id="app" class="app"><p class="muted">Loading…</p></div>
<noscript>This page needs JavaScript.</noscript>
</body>
</html>
`;

const APP_CSS = `:root {
  color-scheme: light dark;
  --bg: #f7f7f5; --surface: #ffffff; --text: #1a1a19; --muted: #6b6b66; --border: #e3e3de;
  --primary: #1a1a19; --primary-text: #ffffff; --warn-bg: #fff4e5; --warn-text: #7a4100; --accent: #175cd3;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #161615; --surface: #1f1f1e; --text: #ececea; --muted: #a3a39e; --border: #33332f;
    --primary: #ececea; --primary-text: #161615; --warn-bg: #3a2a12; --warn-text: #fdb022; --accent: #84adff;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--text); }
body { font-size: 16px; line-height: 1.45; -webkit-text-size-adjust: 100%; }
.app { max-width: 760px; margin: 0 auto; padding: 0 16px calc(24px + env(safe-area-inset-bottom)); }
.bar { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 8px; justify-content: space-between;
  padding: calc(10px + env(safe-area-inset-top)) 0 10px; background: var(--bg); border-bottom: 1px solid var(--border); }
.bar h1 { margin: 0; font-size: 17px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
button { font: inherit; border-radius: 10px; border: 1px solid var(--border); padding: 10px 14px; min-height: 44px; background: var(--surface); color: var(--text); }
button:disabled { opacity: .5; }
button.primary { background: var(--primary); color: var(--primary-text); border-color: var(--primary); font-weight: 600; }
button.link { border: 0; background: transparent; padding: 8px 0; color: var(--accent); }
button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
input, textarea { width: 100%; font: inherit; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border); background: var(--surface); color: var(--text); margin: 4px 0 8px; }
textarea { min-height: 72px; resize: vertical; }
textarea.coedit { min-height: 70vh; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px; white-space: pre; tab-size: 2; }
label { font-size: 14px; color: var(--muted); }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 16px; margin: 16px 0; }
.muted { color: var(--muted); }
.small { font-size: 13px; }
.notice { background: var(--warn-bg); color: var(--warn-text); border-radius: 10px; padding: 8px 12px; }
.notice:empty { display: none; }
.transcript { list-style: none; margin: 12px 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
.transcript .user { align-self: flex-end; max-width: 88%; }
.transcript .user .bubble { background: var(--surface); border: 1px solid var(--border); border-radius: 14px 14px 4px 14px; padding: 10px 12px; }
.bubble { white-space: pre-wrap; overflow-wrap: anywhere; }
.tool { font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
.tool-name { font-weight: 600; margin-right: 6px; }
.feed { list-style: none; margin: 8px 0; padding: 0; display: flex; flex-direction: column; gap: 6px; font-size: 14px; }
.feed .kind { font-weight: 600; margin-right: 6px; }
.feed .mention { border-left: 3px solid var(--accent); padding-left: 6px; }
.feed pre { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; background: var(--bg); border-radius: 8px; padding: 8px; }
.row { display: flex; gap: 8px; }
.row button { flex: 1; }
`;

// Plain browser JavaScript. The page only knows the guest routes; it has no way to approve, stop or
// change anything on the host.
const APP_JS = String.raw`"use strict";
(() => {
  const TOKEN_KEY = "orvlet-collab-token";
  const STATUS_TEXT = { approval: "Waiting for the host", question: "Waiting for the host", running: "Running", failed: "Failed", stopped: "Stopped", done: "Done" };
  const KIND_TEXT = { comment: "Message", suggestion: "Suggested prompt", prompt: "Sent prompt" };
  const ROLE_TEXT = { viewer: "You can read this conversation and send the host a request.", commenter: "You can write to the group. The AI answers contributors only.", contributor: "You are a contributor: mention @AI to ask the AI." };
  const MEDIA_TYPES = { txt: "text/plain", log: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv", json: "application/json" };
  const app = document.getElementById("app");
  const state = { token: null, guest: null, view: null, version: null, loop: null, ended: "", notice: "", drafts: { comment: "", suggest: "", prompt: "" }, attachment: null, opened: {} };
  // The invitation's fragment (#fp=…&code=…) never reaches the server; the code fills the join form.
  const invitedCode = (() => { try { return new URLSearchParams(location.hash.slice(1)).get("code") || ""; } catch { return ""; } })();

  const readToken = () => { try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; } };
  const writeToken = (value) => { try { value ? sessionStorage.setItem(TOKEN_KEY, value) : sessionStorage.removeItem(TOKEN_KEY); } catch {} };

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? "" : String(value));
    }
    for (const child of children.flat()) if (child) node.append(child);
    return node;
  }

  class ApiError extends Error { constructor(status, message) { super(message); this.status = status; } }

  async function api(path, options) {
    const init = { method: (options && options.method) || "GET", headers: {}, signal: options && options.signal, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" };
    if (state.token) init.headers.Authorization = "Bearer " + state.token;
    if (options && options.body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(options.body); }
    const response = await fetch("/api/v1/" + path, init);
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok) throw new ApiError(response.status, (data && data.error) || "The host did not answer.");
    return data;
  }

  function end(message) {
    state.ended = message; state.token = null; writeToken(null);
    inboxForm = null;
    if (state.loop) { state.loop.abort(); state.loop = null; }
    render();
  }

  function renderJoin() {
    const code = el("input", { id: "code", autocomplete: "one-time-code", autocapitalize: "characters", spellcheck: "false", maxlength: "12", required: true, placeholder: "ABCD-EFGH", value: invitedCode || undefined });
    const name = el("input", { id: "name", maxlength: "40", placeholder: "Your name (optional)" });
    const status = el("p", { class: "notice", role: "status", text: state.notice });
    const form = el("form", { class: "card", onsubmit: async (event) => {
      event.preventDefault();
      status.textContent = "Joining…";
      try {
        const result = await api("join", { method: "POST", body: { code: code.value, name: name.value } });
        state.token = result.token; state.guest = result.guest; writeToken(result.token);
        state.notice = ""; startLoop();
      } catch (error) { status.textContent = error.message; }
    } },
      el("h2", { text: "Join a shared task" }),
      el("p", { class: "muted small", text: "Enter the code the host gave you. You will see the task live and can comment or suggest prompts." }),
      el("label", { for: "code", text: "Code" }), code,
      el("label", { for: "name", text: "Name" }), name,
      el("button", { class: "primary", type: "submit", text: "Join" }), status);
    return [el("header", { class: "bar" }, el("h1", { text: "Orvlet shared task" })), form];
  }

  function transcript(task) {
    const list = el("ol", { class: "transcript", "aria-live": "polite" });
    if (task.olderItemsOmitted) list.append(el("li", { class: "muted small", text: "Earlier messages are not shown." }));
    for (const item of task.items) {
      if (item.kind === "user") list.append(el("li", { class: "user" }, el("div", { class: "bubble", text: item.text })));
      else if (item.kind === "assistant") list.append(el("li", { class: "assistant" }, el("div", { class: "bubble", text: item.text + (item.streaming ? " …" : "") })));
      else list.append(el("li", { class: "tool" }, el("span", { class: "tool-name", text: item.tool }), item.subject ? el("span", { text: item.subject }) : null, el("span", { class: "muted", text: " · " + item.status })));
    }
    return list;
  }

  function composer(kind, label, placeholder, maxLength) {
    const status = el("p", { class: "notice", role: "status" });
    const field = el("textarea", { maxlength: String(maxLength), placeholder, "aria-label": label });
    field.value = state.drafts[kind];
    field.addEventListener("input", () => { state.drafts[kind] = field.value; });
    const button = el("button", { class: kind === "prompt" ? "primary" : "", type: "submit", text: label });
    // A message may carry one text file (specs/collab-group-conversation-row1477.md, "Attachments").
    const file = kind === "comment" ? el("input", { type: "file", accept: ".txt,.md,.markdown,.csv,.json,.log", "aria-label": "Attach a text file" }) : null;
    if (file) file.addEventListener("change", async () => {
      const chosen = file.files && file.files[0];
      state.attachment = null;
      if (!chosen) return;
      const extension = (chosen.name.split(".").pop() || "").toLowerCase();
      const mediaType = MEDIA_TYPES[extension];
      const text = mediaType ? await chosen.text() : "";
      if (!mediaType || !text || text.length > 32000) { status.textContent = "Attach a text file (.txt, .md, .csv or .json) of at most 32,000 characters."; file.value = ""; return; }
      state.attachment = { name: chosen.name.slice(0, 120), mediaType, text };
      status.textContent = "";
    });
    const form = el("form", { class: "card", onsubmit: async (event) => {
      event.preventDefault();
      if (button.disabled || !field.value.trim()) return;
      button.disabled = true; status.textContent = "Sending…";
      try {
        const body = { text: field.value };
        if (kind === "comment" && state.attachment) body.attachment = state.attachment;
        const result = await api(kind, { method: "POST", body });
        if (kind === "prompt" && result && result.outcome !== "done") { status.textContent = result.message || "The prompt was not sent."; }
        else {
          status.textContent = result && result.ai ? (result.ai.outcome === "done" ? "The AI is answering." : (result.ai.message || "The AI did not take it.")) : "";
          field.value = ""; state.drafts[kind] = "";
          if (file) { file.value = ""; state.attachment = null; }
        }
      } catch (error) {
        if (error.status === 401 || error.status === 410) { end(error.message); return; }
        status.textContent = error.message;
      } finally { button.disabled = false; }
    } }, field, file, button, status);
    return form;
  }

  function attachmentNode(entry) {
    const meta = entry.attachment;
    if (!meta.available) return el("div", { class: "muted small", text: "Attachment no longer available" });
    const opened = state.opened[meta.id];
    if (opened) return el("pre", { text: opened });
    return el("button", { class: "link", type: "button", text: "Open " + meta.name + " (" + meta.chars + " characters)", onclick: async () => {
      try { const data = await api("attachment?id=" + encodeURIComponent(meta.id)); state.opened[meta.id] = data.text; render(); }
      catch (error) { if (error.status === 401) end(error.message); }
    } });
  }

  function readFileBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || "");
        resolve(result.includes(",") ? result.slice(result.indexOf(",") + 1) : "");
      };
      reader.onerror = () => reject(reader.error || new Error("The file could not be read."));
      reader.readAsDataURL(file);
    });
  }

  let inboxForm = null;
  function inboxComposer() {
    if (inboxForm) return inboxForm;
    const status = el("p", { class: "notice", role: "status" });
    const field = el("textarea", { maxlength: "4000", placeholder: "Ask the host to send something to this task", "aria-label": "Request to the host" });
    const input = el("input", { type: "file", multiple: true, "aria-label": "Files for the host" });
    const button = el("button", { class: "primary", type: "submit", text: "Send request" });
    input.addEventListener("change", () => {
      const files = Array.from(input.files || []);
      const total = files.reduce((sum, file) => sum + file.size, 0);
      if (files.length > 4) status.textContent = "Choose at most four files.";
      else if (total > 10 * 1024 * 1024) status.textContent = "The files must total at most 10 MB.";
      else if (files.some((file) => (file.type || "").toLowerCase().startsWith("image/") && !["image/png", "image/jpeg", "image/gif", "image/webp"].includes((file.type || "").toLowerCase()))) status.textContent = "Images must be PNG, JPEG, GIF or WebP.";
      else status.textContent = "";
    });
    const form = el("form", { class: "card", onsubmit: async (event) => {
      event.preventDefault();
      if (button.disabled || !field.value.trim()) return;
      const files = Array.from(input.files || []);
      if (files.length > 4) { status.textContent = "Choose at most four files."; return; }
      const total = files.reduce((sum, file) => sum + file.size, 0);
      if (total > 10 * 1024 * 1024) { status.textContent = "The files must total at most 10 MB."; return; }
      if (files.some((file) => (file.type || "").toLowerCase().startsWith("image/") && !["image/png", "image/jpeg", "image/gif", "image/webp"].includes((file.type || "").toLowerCase()))) { status.textContent = "Images must be PNG, JPEG, GIF or WebP."; return; }
      button.disabled = true; field.disabled = true; input.disabled = true; status.textContent = "Sending…";
      try {
        const body = { text: field.value, files: await Promise.all(files.map(async (file) => ({ name: file.name.slice(0, 200), mediaType: (file.type || "application/octet-stream").slice(0, 100), dataBase64: await readFileBase64(file) }))) };
        const accepted = await api("inbox", { method: "POST", body });
        if (!accepted || accepted.ok !== true || accepted.held !== true) throw new Error("The host did not hold the request.");
        field.value = ""; input.value = ""; status.textContent = "Waiting for the host to send it.";
      } catch (error) {
        if (error.status === 401 || error.status === 410) { end(error.message); return; }
        status.textContent = error.message;
      } finally { button.disabled = false; field.disabled = false; input.disabled = false; }
    } }, el("h2", { class: "small muted", text: "Send a request to the host" }), el("p", { class: "muted small", text: "The host decides whether it reaches this task. Up to four files, 10 MB in total; images must be PNG, JPEG, GIF or WebP." }), field, input, button, status);
    inboxForm = form;
    return form;
  }

  function renderTask() {
    const view = state.view;
    const task = view && view.task;
    const nodes = [el("header", { class: "bar" },
      el("h1", { text: task ? task.title : "Shared task" }),
      el("button", { class: "link", type: "button", text: "Leave", onclick: async () => { try { await api("leave", { method: "POST", body: {} }); } catch {} end("You left the session."); } }))];
    if (!task) { nodes.push(el("p", { class: "muted", text: "Waiting for the task…" })); return nodes; }
    nodes.push(el("p", { class: "muted small", text: (STATUS_TEXT[task.status] || task.status) + (state.guest ? " · You are " + state.guest.name : "") }));
    nodes.push(el("p", { class: "muted small", "data-testid": "collab-role", text: ROLE_TEXT[view.role] || "" }));
    if (task.waitingForHost) nodes.push(el("p", { class: "notice", text: "Waiting for the host." }));
    if (view.doc) nodes.push(el("p", {}, el("a", { href: "/coedit", "data-testid": "collab-open-coedit", text: "Open the shared file (" + view.doc.name + ")" })));
    nodes.push(transcript(task));
    if (view.feed.length) {
      nodes.push(el("h2", { class: "small muted", text: "The group" }));
      nodes.push(el("ul", { class: "feed" }, view.feed.slice(-40).map((entry) => el("li", { class: entry.mentions && entry.mentions.includes(view.you) ? "mention" : "" },
        el("span", { class: "kind", text: entry.guest + " · " + (KIND_TEXT[entry.kind] || entry.kind) }), el("span", { text: entry.text }),
        entry.attachment ? attachmentNode(entry) : null))));
    }
    nodes.push(inboxComposer());
    if (view.role === "viewer") return nodes;
    nodes.push(composer("comment", "Send to the group", view.role === "contributor" ? "Message the group; mention @AI to ask the AI" : "Message the group; mention someone with @name", 2000));
    nodes.push(composer("suggest", "Suggest prompt", "A prompt the host could send", 4000));
    if (view.canPrompt) nodes.push(composer("prompt", "Send prompt", "The host allows you to send a prompt to this task", 4000));
    return nodes;
  }

  function render() {
    const active = document.activeElement;
    const selection = active && typeof active.selectionStart === "number" ? [active.selectionStart, active.selectionEnd] : null;
    const focusedLabel = active && active.getAttribute ? active.getAttribute("aria-label") : null;
    app.replaceChildren(...(state.ended
      ? [el("header", { class: "bar" }, el("h1", { text: "Orvlet shared task" })), el("div", { class: "card" }, el("p", { text: state.ended }))]
      : state.token ? renderTask() : renderJoin()));
    if (active && app.contains(active)) { active.focus(); if (selection && active.setSelectionRange) active.setSelectionRange(...selection); }
    if (focusedLabel) { const again = app.querySelector('[aria-label="' + focusedLabel.replace(/"/g, "") + '"]'); if (again && again !== active) { again.focus(); if (again.setSelectionRange) again.setSelectionRange(again.value.length, again.value.length); } }
  }

  async function startLoop() {
    if (state.loop) state.loop.abort();
    const loop = new AbortController();
    state.loop = loop;
    render();
    let failures = 0;
    while (!loop.signal.aborted && state.token) {
      try {
        const query = state.version === null ? "" : "?after=" + state.version;
        const data = await api("view" + query, { signal: loop.signal });
        failures = 0;
        state.version = data.version; state.view = data;
        if (data.ended) { end(data.ended); return; }
        render();
      } catch (error) {
        if (loop.signal.aborted) return;
        if (error.status === 401) { end(error.message); return; }
        failures += 1;
        if (failures >= 3) { end("The connection to the host was lost. The host may have stopped sharing."); return; }
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
  }

  state.token = readToken();
  if (state.token) startLoop(); else render();
})();
`;

// The co-editing page (specs/collab-coediting.md, "Guest page /coedit"): its script is the bundled
// guest client (Yjs), served from the app; the page itself has no inline script or style.
const COEDIT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>Orvlet shared file</title>
<link rel="stylesheet" href="/app.css">
<script src="/coedit.js" defer></script>
</head>
<body>
<div class="app">
<header class="bar"><h1 id="coedit-name">Shared file</h1><a href="/">Back to the task</a></header>
<p id="coedit-status" class="muted small" role="status">Connecting…</p>
<p id="coedit-peers" class="muted small"></p>
<textarea id="coedit-text" aria-label="Shared file" spellcheck="false" class="coedit" disabled></textarea>
<p class="muted small"><a href="/coedit-licenses.txt">Licenses</a> of the software this page uses (yjs, lib0, y-protocols, isomorphic.js; MIT).</p>
</div>
<noscript>This page needs JavaScript.</noscript>
</body>
</html>
`;

export const COLLAB_COEDIT_PAGE: CollabWebAsset = { body: COEDIT_HTML, contentType: "text/html; charset=utf-8" };

export interface CollabWebAsset {
  body: string;
  contentType: string;
}

export const COLLAB_WEB_ASSETS: Readonly<Record<string, CollabWebAsset>> = {
  "/": { body: INDEX_HTML, contentType: "text/html; charset=utf-8" },
  "/app.js": { body: APP_JS, contentType: "text/javascript; charset=utf-8" },
  "/app.css": { body: APP_CSS, contentType: "text/css; charset=utf-8" },
};
