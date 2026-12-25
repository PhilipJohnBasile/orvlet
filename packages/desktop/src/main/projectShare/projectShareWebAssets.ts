// The member page of a project share (specs/project-share-members-row1478.md): static HTML, CSS and a
// dependency-free script, no inline script or style, no remote fonts. Everything from the host is
// inserted with textContent. The token lives only in this page's memory and session storage, and is
// sent only in the Authorization header. The page reuses the guest page's stylesheet.
import { COLLAB_WEB_ASSETS } from "../collab/collabWebAssets.js";

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>Orvlet shared project</title>
<link rel="stylesheet" href="/app.css">
<script src="/project.js" defer></script>
</head>
<body>
<main class="app">
<div id="app"><p class="muted">Loading…</p></div>
<section id="policy" class="card" aria-label="Roles and budgets" hidden></section>
</main>
<noscript>This page needs JavaScript.</noscript>
</body>
</html>
`;

const PROJECT_JS = String.raw`"use strict";
(() => {
  const TOKEN_KEY = "orvlet-project-share-token";
  const ROLE_TEXT = { read: "You can read what the host shared.", chat: "You can message shared conversations and branch them.", edit: "You can message, branch and edit shared files." };
  const app = document.getElementById("app");
  const policyPanel = document.getElementById("policy");
  let policy = null;
  let policyNotice = "";
  let policyError = "";
  let policyPending = null;
  const invitedCode = (() => { try { return new URLSearchParams(location.hash.slice(1)).get("code") || ""; } catch { return ""; } })();
  const state = { token: null, view: null, version: null, loop: null, ended: "", open: null, task: null, taskVersion: null, taskLoop: null, file: null, status: "" };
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
  function resetPolicy() {
    if (policyPending) policyPending.abort();
    policyPending = null;
    policy = null;
    policyNotice = "";
    policyError = "";
    renderPolicy();
  }
  async function policyAction(path, body, notice) {
    if (policyPending || !state.token) return;
    const operation = new AbortController();
    policyPending = operation;
    policyNotice = "";
    policyError = "";
    renderPolicy();
    try {
      const next = await api(path, body ? { method: "POST", body, signal: operation.signal } : { signal: operation.signal });
      if (operation.signal.aborted) return;
      policy = next;
      policyNotice = notice || "";
    } catch (error) {
      if (operation.signal.aborted) return;
      if (error.status === 401) { end(error.message); return; }
      if (error.status === 403 || error.status === 409) policy = null;
      policyError = error.message;
    } finally {
      if (policyPending === operation) {
        policyPending = null;
        renderPolicy();
      }
    }
  }
  const scopeName = (scope) => scope.kind === "workspace" ? "Workspace" : scope.kind === "group" ? "Group " + scope.id : "Personal";
  function renderPolicy() {
    policyPanel.hidden = !state.token || !state.view || Boolean(state.ended);
    if (policyPanel.hidden) { policyPanel.replaceChildren(); return; }
    const control = (label, onclick) => el("button", { type: "button", text: label, disabled: Boolean(policyPending), onclick });
    const nodes = [
      el("h2", { text: "Roles and budgets" }),
      control(policy ? "Refresh roles and budgets" : "Load roles and budgets", () => policyAction("policy")),
      policyPending ? el("p", { class: "muted", role: "status", text: "Waiting for the policy owner…" }) : null,
      policyNotice ? el("p", { role: "status", text: policyNotice }) : null,
      policyError ? el("p", { class: "notice", role: "alert", text: policyError }) : null,
    ];
    if (policy) {
      const person = policy.person;
      const remaining = person.remaining;
      const requestText = (request) => scopeName(request.scope) + " · " + request.role + " · " + request.status;
      const personName = (id) => policy.people.find((person) => person.id === id)?.name || "Member";
      const role = el("select", { id: "policy-role", disabled: Boolean(policyPending) },
        ["viewer", "member", "admin", "owner"].map((value) => el("option", { value, text: value })));
      const group = el("input", { id: "policy-group", maxlength: 200, disabled: Boolean(policyPending), autocomplete: "off" });
      nodes.push(
        el("p", { text: person.name + (person.mayStartRuns ? " · Can start model runs" : " · Cannot start model runs") }),
        el("h3", { text: "Effective roles" }),
        person.permissions.length ? el("ul", {}, person.permissions.map((entry) => el("li", { text: scopeName(entry.scope) + " · " + entry.role })))
          : el("p", { class: "muted", text: "No role has been granted." }),
        el("h3", { text: "Remaining tokens" }),
        remaining.length ? el("ul", {}, remaining.map((entry) => el("li", { text: scopeName(entry.scope) + " · " + entry.remaining.toLocaleString("en-US") })))
          : el("p", { class: "muted", text: "No token limit applies to this person." }),
        el("form", { onsubmit: (event) => {
          event.preventDefault();
          const id = group.value.trim();
          void policyAction("policy/request", { scope: id ? { kind: "group", id } : { kind: "workspace" }, role: role.value }, "Role request submitted.");
        } }, el("h3", { text: "Request a role" }),
        el("label", { for: "policy-role", text: "Role" }), role,
        el("label", { for: "policy-group", text: "Group ID (leave blank for workspace)" }), group,
        el("button", { class: "primary", type: "submit", text: "Request role", disabled: Boolean(policyPending) })),
        el("h3", { text: "Your requests" }),
        policy.myRequests.length ? el("ul", {}, policy.myRequests.map((request) => el("li", {},
          el("p", { text: requestText(request) }),
          request.status === "pending" ? control("Withdraw request", () => policyAction("policy/withdraw", { requestId: request.id }, "Request withdrawn.")) : null)))
          : el("p", { class: "muted", text: "You have no role requests." }),
        el("h3", { text: "Requests you can decide" }),
        policy.toDecide.length ? el("ul", {}, policy.toDecide.map((request) => el("li", {},
          el("p", { text: personName(request.requesterId) + " · " + requestText(request) }),
          el("div", { class: "row" },
            control("Approve request", () => policyAction("policy/decide", { requestId: request.id, approve: true }, "Request approved.")),
            control("Reject request", () => policyAction("policy/decide", { requestId: request.id, approve: false }, "Request rejected."))))))
          : el("p", { class: "muted", text: "There are no requests for you to decide." }),
      );
    }
    policyPanel.replaceChildren(...nodes.filter(Boolean));
  }
  function end(message) {
    state.ended = message; state.token = null; writeToken(null);
    resetPolicy();
    for (const loop of [state.loop, state.taskLoop]) if (loop) loop.abort();
    state.loop = null; state.taskLoop = null; render();
  }
  function renderJoin() {
    const code = el("input", { id: "code", autocomplete: "one-time-code", maxlength: "12", required: true, placeholder: "ABCD-EFGH", value: invitedCode || undefined });
    const name = el("input", { id: "name", maxlength: "40", placeholder: "Your name (optional)" });
    const status = el("p", { class: "notice", role: "status" });
    return [el("header", { class: "bar" }, el("h1", { text: "Orvlet shared project" })), el("form", { class: "card", onsubmit: async (event) => {
      event.preventDefault(); status.textContent = "Joining…";
      try { const result = await api("join", { method: "POST", body: { code: code.value, name: name.value } }); state.token = result.token; writeToken(result.token); startLoop(); }
      catch (error) { status.textContent = error.message; }
    } }, el("h2", { text: "Join a shared project" }), el("p", { class: "muted small", text: "Enter the code the host gave you. Compare the certificate fingerprint the host shows with the one in your browser's certificate details first." }),
      el("label", { for: "code", text: "Code" }), code, el("label", { for: "name", text: "Name" }), name, el("button", { class: "primary", type: "submit", text: "Join" }), status)];
  }
  async function openTask(id) {
    if (state.taskLoop) state.taskLoop.abort();
    state.open = { kind: "task", id }; state.task = null; state.taskVersion = null; state.file = null; render();
    const loop = new AbortController(); state.taskLoop = loop;
    while (!loop.signal.aborted && state.token) {
      try {
        const data = await api("task?id=" + encodeURIComponent(id) + (state.taskVersion === null ? "" : "&after=" + state.taskVersion), { signal: loop.signal });
        state.taskVersion = data.version; state.task = data.task; render();
      } catch (error) {
        if (loop.signal.aborted) return;
        if (error.status === 401) { end(error.message); return; }
        state.status = error.message; render(); return;
      }
    }
  }
  async function openFile(path) {
    if (state.taskLoop) state.taskLoop.abort();
    state.open = { kind: "file", path }; state.file = null; render();
    try { state.file = await api("file?path=" + encodeURIComponent(path)); }
    catch (error) { if (error.status === 401) { end(error.message); return; } state.status = error.message; }
    render();
  }
  function taskPane() {
    const view = state.view; const task = state.task; const nodes = [];
    if (!task) return [el("p", { class: "muted", text: "Loading the conversation…" })];
    nodes.push(el("h2", { text: task.title || "Conversation" }));
    if (task.waitingForHost) nodes.push(el("p", { class: "notice", text: "Waiting for the host." }));
    nodes.push(el("ol", { class: "transcript" }, task.items.map((item) => item.kind === "tool"
      ? el("li", { class: "tool" }, el("span", { class: "tool-name", text: item.tool }), el("span", { class: "muted", text: " · " + item.status }))
      : el("li", { class: item.kind }, el("div", { class: "bubble", text: item.text })))));
    if (view.role !== "read") {
      const field = el("textarea", { maxlength: "4000", "aria-label": "Message", placeholder: "Message this conversation (the AI answers)" });
      const status = el("p", { class: "notice", role: "status" });
      nodes.push(el("form", { class: "card", onsubmit: async (event) => {
        event.preventDefault(); if (!field.value.trim()) return; status.textContent = "Sending…";
        try { const result = await api("message", { method: "POST", body: { taskId: state.open.id, text: field.value } }); status.textContent = result.outcome === "done" ? "" : (result.message || "Not sent."); if (result.outcome === "done") field.value = ""; }
        catch (error) { if (error.status === 401) { end(error.message); return; } status.textContent = error.message; }
      } }, field, el("div", { class: "row" }, el("button", { class: "primary", type: "submit", text: "Send" }), el("button", { type: "button", text: "Branch", onclick: async () => {
        status.textContent = "Branching…";
        try { const result = await api("branch", { method: "POST", body: { taskId: state.open.id } }); if (result.outcome === "done") openTask(result.taskId); else status.textContent = result.message || "Not branched."; }
        catch (error) { status.textContent = error.message; }
      } })), status));
    }
    return nodes;
  }
  function filePane() {
    const view = state.view; const file = state.file;
    if (!file) return [el("p", { class: "muted", text: state.status || "Loading the file…" })];
    const field = el("textarea", { class: "coedit", "aria-label": "File", spellcheck: "false" });
    field.value = file.content; if (view.role !== "edit") field.setAttribute("readonly", "");
    const status = el("p", { class: "notice", role: "status" });
    const nodes = [el("h2", { text: file.path }), field];
    if (view.role === "edit") nodes.push(el("button", { class: "primary", type: "button", text: "Save", onclick: async () => {
      status.textContent = "Saving…";
      try {
        const result = await api("file", { method: "POST", body: { path: file.path, content: field.value, expectedSha256: file.sha256 } });
        if (result.status === "saved") { file.content = field.value; file.sha256 = result.sha256; status.textContent = "Saved."; }
        else status.textContent = result.status === "conflict" ? "The file changed on the host's Mac. Reload it first." : (result.message || "Not saved.");
      } catch (error) { status.textContent = error.message; }
    } }), status);
    return nodes;
  }
  function render() {
    if (state.ended) { app.replaceChildren(el("header", { class: "bar" }, el("h1", { text: "Orvlet shared project" })), el("div", { class: "card" }, el("p", { text: state.ended }))); return; }
    if (!state.token) { app.replaceChildren(...renderJoin()); return; }
    const view = state.view;
    if (!view) { app.replaceChildren(el("p", { class: "muted", text: "Waiting for the host…" })); return; }
    const list = el("div", { class: "card" },
      el("p", { class: "muted small", text: ROLE_TEXT[view.role] || "" }),
      el("h2", { class: "small muted", text: "Conversations" }),
      el("ul", { class: "feed" }, view.tasks.map((task) => el("li", {}, el("button", { class: "link", type: "button", text: (task.branchOf ? "Your branch: " : "") + task.title + (task.unavailable ? " (unavailable)" : ""), onclick: () => openTask(task.id) })))),
      el("h2", { class: "small muted", text: "Files" }),
      el("ul", { class: "feed" }, view.files.map((file) => el("li", {}, el("button", { class: "link", type: "button", text: file.path + (file.kind === "file" ? "" : " (" + file.kind + ")"), onclick: () => openFile(file.path) })))));
    const pane = state.open ? el("div", { class: "card" }, ...(state.open.kind === "task" ? taskPane() : filePane())) : null;
    app.replaceChildren(el("header", { class: "bar" }, el("h1", { text: view.project.name }), el("button", { class: "link", type: "button", text: "Leave", onclick: async () => { try { await api("leave", { method: "POST", body: {} }); } catch {} end("You left the project."); } })), list, pane);
  }
  async function startLoop() {
    if (state.loop) state.loop.abort();
    const loop = new AbortController(); state.loop = loop; render();
    let failures = 0;
    while (!loop.signal.aborted && state.token) {
      try {
        const data = await api("view" + (state.version === null ? "" : "?after=" + state.version), { signal: loop.signal });
        failures = 0; state.version = data.version;
        if (data.ended) { end(data.ended); return; }
        const bindingChanged = state.view?.policyBindingRevision !== data.policyBindingRevision;
        state.view = data; render();
        if (bindingChanged || policyPanel.hidden) resetPolicy();
      } catch (error) {
        if (loop.signal.aborted) return;
        if (error.status === 401) { end(error.message); return; }
        failures += 1; if (failures >= 3) { end("The connection to the host was lost."); return; }
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
  }
  state.token = readToken();
  if (state.token) startLoop(); else render();
})();
`;

export const PROJECT_SHARE_WEB_ASSETS: Readonly<Record<string, { body: string; contentType: string }>> = {
  "/": { body: INDEX_HTML, contentType: "text/html; charset=utf-8" },
  "/project.js": { body: PROJECT_JS, contentType: "text/javascript; charset=utf-8" },
  "/app.css": {
    ...COLLAB_WEB_ASSETS["/app.css"]!,
    body: COLLAB_WEB_ASSETS["/app.css"]!.body + "\n#policy select { display: block; width: 100%; min-height: 44px; margin: 4px 0 8px; font: inherit; color: var(--text); background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 8px 12px; }\n#policy select:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }\n",
  },
};
