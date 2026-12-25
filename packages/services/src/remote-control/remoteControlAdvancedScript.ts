// The phone page's opt-in pages (rows 3218-3220, specs/remote-control.md, "Opt-in phone pages"), served as
// /advanced.js and loaded only after the Mac reports that the owner turned a page on for this device. Plain
// browser JavaScript; everything from the Mac is inserted with textContent. A device without the switch never
// loads this file, and the routes answer 403 to it regardless.
export const REMOTE_CONTROL_ADVANCED_JS = String.raw`"use strict";
(() => {
  const phone = window.OrvletPhone;
  if (!phone || !phone.registerPage) return;
  const { el, state } = phone;
  const TOKEN_KEY = "orvlet-remote-control-token";
  const token = () => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } };
  const q = (params) => new URLSearchParams(params).toString();
  const notice = (view) => el("p", { class: "notice", role: "status", text: view.error || "" });
  const bytes = (n) => n < 1024 ? n + " B" : n < 1048576 ? Math.round(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB";
  const hasGrant = (scope) => Array.isArray(state.grantScopes) && state.grantScopes.includes(scope);
  const fail = (view, error) => { view.error = error && error.message ? error.message : "That did not work."; phone.render(); };
  const confirmCard = (view, message, run) => { view.confirm = { message, run }; phone.render(); };
  const renderConfirm = (view) => view.confirm ? el("section", { class: "card", id: "confirm-card", role: "alertdialog" },
    el("p", { text: view.confirm.message }),
    el("div", { class: "row" },
      el("button", { type: "button", id: "confirm-yes", class: "primary", onclick: () => { const run = view.confirm.run; view.confirm = null; void run(); }, text: "Confirm" }),
      el("button", { type: "button", id: "confirm-no", onclick: () => { view.confirm = null; phone.render(); }, text: "Cancel" }))) : null;

  // ── Workspace (row 3218) ──
  const ws = { tab: "files", projects: null, project: null, path: "", entries: null, file: null, mediaUrl: null, status: null, branches: null, review: null, comments: [], pulls: null, pull: null, terminal: null, error: "", confirm: null, commitMessage: "", ticked: {} };
  const wsAvailable = () => !!(state.access && state.access.workspace) && hasGrant("filesystem:read");
  const wsApi = (path, options) => phone.api("phone/ws/" + path, options);
  const projectQuery = (extra) => q({ project: ws.project, ...(extra || {}) });

  async function wsOpen(tab) {
    ws.error = ""; ws.file = null;
    if (["files", "review", "git", "terminal", "pulls"].includes(tab)) ws.tab = tab;
    try { const data = await wsApi("projects"); ws.projects = data.projects || []; if (!ws.project && ws.projects.length) ws.project = ws.projects[0].id; } catch (error) { ws.projects = []; ws.error = error.message; }
    if (ws.project) await wsLoadTab();
    phone.render();
  }
  async function wsLoadTab() {
    ws.error = "";
    try {
      if (ws.tab === "files") { ws.entries = await wsApi("files?" + projectQuery({ path: ws.path })); }
      else if (ws.tab === "git") { ws.status = await wsApi("git/status?" + projectQuery()); ws.branches = (await wsApi("git/branches?" + projectQuery())).branches; }
      else if (ws.tab === "review") { ws.review = await wsApi("review/diff?" + projectQuery()); ws.comments = (await wsApi("review/comments?" + projectQuery())).comments || []; }
      else if (ws.tab === "pulls") { ws.pulls = (await wsApi("pulls?" + projectQuery())).pullRequests; ws.pull = null; }
    } catch (error) { ws.error = error.message; }
  }
  async function wsSetTab(tab) { if (ws.terminal && tab !== "terminal") { /* the shell stays open until closed */ } ws.tab = tab; ws.file = null; ws.confirm = null; await wsLoadTab(); phone.render(); }

  async function openFile(name) {
    const path = ws.path ? ws.path + "/" + name : name;
    ws.error = "";
    try {
      const info = await wsApi("file?" + projectQuery({ path }));
      ws.file = { ...info, path };
      if (ws.mediaUrl) { URL.revokeObjectURL(ws.mediaUrl); ws.mediaUrl = null; }
      if (info.kind === "image" || info.kind === "audio" || info.kind === "video") {
        const response = await fetch("/api/v1/phone/ws/raw?" + projectQuery({ path }), { headers: { Authorization: "Bearer " + token() }, cache: "no-store", credentials: "omit" });
        if (!response.ok) { let data = null; try { data = await response.json(); } catch {} throw new Error((data && data.error) || "The file could not be loaded."); }
        ws.mediaUrl = URL.createObjectURL(await response.blob());
      }
    } catch (error) { ws.error = error.message; }
    phone.render();
  }
  async function downloadFile() {
    try {
      const response = await fetch("/api/v1/phone/ws/raw?" + projectQuery({ path: ws.file.path }), { headers: { Authorization: "Bearer " + token() }, cache: "no-store", credentials: "omit" });
      if (!response.ok) throw new Error("The file could not be loaded.");
      const url = URL.createObjectURL(await response.blob());
      const link = el("a", { href: url, download: ws.file.name }); document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (error) { ws.error = error.message; phone.render(); }
  }

  function renderFilePreview() {
    const f = ws.file;
    const head = [el("button", { type: "button", class: "link", id: "file-back", onclick: () => { ws.file = null; if (ws.mediaUrl) { URL.revokeObjectURL(ws.mediaUrl); ws.mediaUrl = null; } phone.render(); }, text: "‹ Files" }), el("h2", { text: f.name })];
    if (f.kind === "secret") return [...head, el("p", { class: "notice", id: "file-secret", text: f.message })];
    if (f.kind === "text" || f.kind === "markdown") return [...head, f.truncated ? el("p", { class: "muted small", text: "Showing the first 512 KB." }) : null, el("pre", { id: "file-text", text: f.text })];
    if (f.kind === "csv") return [...head, el("div", { class: "table-wrap" }, el("table", { id: "file-csv" }, f.rows.map((row, index) => el("tr", {}, row.map((cell) => el(index === 0 ? "th" : "td", { text: cell })))))), f.truncated ? el("p", { class: "muted small", text: "Showing the first rows." }) : null];
    if (f.kind === "image") return [...head, ws.mediaUrl ? el("img", { id: "file-image", class: "stream-image", src: ws.mediaUrl, alt: f.name }) : el("p", { class: "muted", text: "Loading…" })];
    if (f.kind === "audio") return [...head, ws.mediaUrl ? el("audio", { id: "file-audio", controls: true, src: ws.mediaUrl }) : el("p", { class: "muted", text: "Loading…" })];
    if (f.kind === "video") return [...head, ws.mediaUrl ? el("video", { id: "file-video", controls: true, playsinline: true, class: "stream-image", src: ws.mediaUrl }) : el("p", { class: "muted", text: "Loading…" })];
    if (f.kind === "pdf") return [...head, el("p", { id: "file-pdf", class: "muted", text: "PDF · " + bytes(f.size) }), el("button", { type: "button", id: "file-download", onclick: () => void downloadFile(), text: "Download" })];
    if (f.kind === "zip") return [...head, el("p", { class: "muted small", text: f.entries.length + " entries · " + bytes(f.size) + " (not extracted)" }), el("ul", { class: "plain", id: "file-zip" }, f.entries.map((entry) => el("li", { text: entry.name + (entry.directory ? "" : " · " + bytes(entry.size)) })))];
    return [...head, el("p", { class: "muted", text: "No preview for this file · " + bytes(f.size) })];
  }

  function renderFiles() {
    if (ws.file) return renderFilePreview();
    if (!ws.entries) return [el("p", { class: "muted", role: "status", text: "Loading…" })];
    const up = ws.path ? el("li", {}, el("button", { type: "button", class: "task", id: "files-up", onclick: () => { ws.path = ws.path.split("/").slice(0, -1).join("/"); void wsLoadTab().then(() => phone.render()); }, text: "‹ " + (ws.path.split("/").slice(0, -1).join("/") || "Project root") })) : null;
    return [el("p", { class: "muted small", id: "files-path", text: "/" + ws.path }), el("ul", { class: "tasks", id: "files-list" }, [up, ...ws.entries.entries.map((entry) => el("li", {},
      el("button", { type: "button", class: "task", "data-name": entry.name, onclick: () => { if (entry.kind === "dir") { ws.path = ws.path ? ws.path + "/" + entry.name : entry.name; void wsLoadTab().then(() => phone.render()); } else void openFile(entry.name); } },
        el("span", { class: "title", text: (entry.kind === "dir" ? "📁 " : "") + entry.name }),
        el("span", { class: "meta", text: entry.kind === "dir" ? "Folder" : bytes(entry.size) + (entry.secret ? " · may contain secrets" : "") }))))])];
  }

  function renderGit() {
    if (!ws.status) return [el("p", { class: "muted", role: "status", text: ws.error || "Loading…" })];
    const entries = ws.status.entries || [];
    const ticked = () => Object.keys(ws.ticked).filter((path) => ws.ticked[path]);
    const message = el("input", { id: "commit-message", placeholder: "Commit message", maxlength: "2000", value: ws.commitMessage });
    message.addEventListener("input", () => { ws.commitMessage = message.value; });
    return [el("p", { id: "git-branch", class: "muted", text: "Branch " + ws.status.branch }),
      el("h2", { text: "Changes" }),
      entries.length === 0 ? el("p", { class: "muted", text: "Nothing to commit." }) : el("ul", { class: "plain", id: "git-changes" }, entries.map((entry) => el("li", {}, el("label", {}, el("input", { type: "checkbox", "data-path": entry.path, checked: !!ws.ticked[entry.path], onchange: (event) => { ws.ticked[entry.path] = event.target.checked; } }), " " + entry.code.trim() + " " + entry.path)))),
      hasGrant("source-control:write") && entries.length ? [message, el("button", { type: "button", class: "primary", id: "commit-button", onclick: () => {
        const paths = ticked(); if (paths.length === 0 || !ws.commitMessage.trim()) { ws.error = "Tick the files and type a message."; phone.render(); return; }
        confirmCard(ws, "Commit " + paths.length + " file(s) on " + ws.status.branch + "?", async () => { try { await wsApi("git/commit", { method: "POST", body: { project: ws.project, paths, message: ws.commitMessage, confirm: true } }); ws.commitMessage = ""; ws.ticked = {}; ws.error = "Committed."; await wsLoadTab(); } catch (error) { ws.error = error.message; } phone.render(); });
      }, text: "Commit ticked files" })] : null,
      el("h2", { text: "Branches" }),
      el("ul", { class: "plain", id: "git-branches" }, (ws.branches || []).map((branch) => el("li", {}, branch.current ? el("strong", { text: branch.name + " (current)" }) : el("button", { type: "button", class: "link", "data-branch": branch.name, onclick: () => hasGrant("source-control:write") && confirmCard(ws, "Switch to " + branch.name + "?", async () => { try { await wsApi("git/switch", { method: "POST", body: { project: ws.project, branch: branch.name, confirm: true } }); ws.error = "Switched to " + branch.name + "."; await wsLoadTab(); } catch (error) { ws.error = error.message; } phone.render(); }), text: branch.name }))))];
  }

  // Word-level pieces were computed by the Mac; each piece is plain text.
  function diffLine(file, line) {
    const label = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
    const number = line.type === "del" ? line.oldLine : line.newLine;
    const side = line.type === "del" ? "old" : "new";
    const body = line.words ? line.words.map((piece) => el("span", { class: piece.t === "same" ? "" : "word-" + piece.t, text: piece.s })) : [el("span", { text: line.text })];
    const mine = (ws.comments || []).filter((comment) => comment.path === file.path && comment.line === number && comment.side === side);
    return el("div", { class: "diff-line diff-" + line.type, "data-line": String(number), "data-side": side },
      el("button", { type: "button", class: "diff-gutter", "aria-label": "Comment on line " + number, onclick: () => commentOn(file.path, number, side), text: String(number || "") }),
      el("code", {}, el("span", { text: label }), body),
      mine.map((comment) => el("div", { class: "review-comment", text: comment.text })));
  }
  function commentOn(path, line, side) {
    if (!hasGrant("source-control:write")) return;
    const text = window.prompt("Comment on " + path + ":" + line);
    if (!text || !text.trim()) return;
    void wsApi("review/comments", { method: "POST", body: { project: ws.project, path, line, side, text } }).then(() => wsLoadTab()).then(() => phone.render()).catch((error) => fail(ws, error));
  }
  function renderReview() {
    if (!ws.review) return [el("p", { class: "muted", role: "status", text: ws.error || "Loading…" })];
    if (ws.review.files.length === 0) return [el("p", { class: "muted", text: "No changes to review." })];
    return ws.review.files.map((file) => el("section", { class: "card review-file", "data-path": file.path },
      el("h2", { text: file.path }),
      file.secret ? el("p", { class: "notice", text: "This file may contain secrets. Open it on your Mac." }) : file.binary ? el("p", { class: "muted", text: "Binary file." }) : file.hunks.map((hunk) => el("div", { class: "hunk" }, el("p", { class: "muted small", text: hunk.header }), hunk.lines.map((line) => diffLine(file, line))))));
  }

  async function terminalLoop(id) {
    let after = 0;
    while (ws.terminal && ws.terminal.id === id) {
      try {
        const out = await wsApi("terminals/" + id + "/output?" + projectQuery({ after: String(after) }));
        after = out.next; ws.terminal.text = (ws.terminal.text + out.text).slice(-60000);
        const pre = document.getElementById("terminal-output"); if (pre) { pre.textContent = ws.terminal.text; pre.scrollTop = pre.scrollHeight; }
        if (out.exited) { ws.terminal.exited = true; phone.render(); return; }
      } catch (error) { if (ws.terminal && ws.terminal.id === id) { ws.error = error.message; ws.terminal = null; phone.render(); } return; }
    }
  }
  async function openTerminal() {
    try { const made = await wsApi("terminals", { method: "POST", body: { project: ws.project } }); ws.terminal = { id: made.terminalId, text: "", exited: false }; void terminalLoop(made.terminalId); } catch (error) { ws.error = error.message; }
    phone.render();
  }
  async function closeTerminal() { const id = ws.terminal && ws.terminal.id; ws.terminal = null; if (id) { try { await wsApi("terminals/" + id + "?" + projectQuery(), { method: "DELETE" }); } catch {} } phone.render(); }
  function renderTerminal() {
    if (!ws.terminal) return [el("p", { class: "muted", text: "A shell in the project, on your Mac." }), hasGrant("terminal:operate") ? el("button", { type: "button", class: "primary", id: "terminal-open", onclick: () => void openTerminal(), text: "Open terminal" }) : el("p", { class: "muted", text: "This device was not given terminal access." })];
    const input = el("input", { id: "terminal-input", placeholder: "Type a command", autocapitalize: "off", autocomplete: "off", spellcheck: "false" });
    const send = () => { const data = input.value + "\n"; input.value = ""; void wsApi("terminals/" + ws.terminal.id + "/input?" + projectQuery(), { method: "POST", body: { project: ws.project, data } }).catch((error) => fail(ws, error)); };
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); send(); } });
    return [el("pre", { id: "terminal-output", class: "terminal", text: ws.terminal.text }), ws.terminal.exited ? el("p", { class: "muted", text: "The shell ended." }) : [input, el("div", { class: "row" }, el("button", { type: "button", id: "terminal-send", onclick: send, text: "Send" }), el("button", { type: "button", id: "terminal-close", class: "danger", onclick: () => void closeTerminal(), text: "Close terminal" }))]];
  }

  async function openPull(number) { try { ws.pull = await wsApi("pulls/" + number + "?" + projectQuery()); } catch (error) { ws.error = error.message; } phone.render(); }
  function renderPulls() {
    if (ws.pull) {
      const p = ws.pull; const title = el("input", { id: "pr-title", value: p.title, maxlength: "300" }); const body = el("textarea", { id: "pr-body", rows: "5" }); body.value = p.body;
      return [el("button", { type: "button", class: "link", onclick: () => { ws.pull = null; phone.render(); }, text: "‹ Pull requests" }),
        el("h2", { text: "#" + p.number + " " + p.title }), el("p", { class: "muted small", text: p.state + " · " + p.author + (p.labels.length ? " · " + p.labels.join(", ") : "") + (p.reviewers.length ? " · reviewers: " + p.reviewers.join(", ") : "") }),
        el("h2", { text: "Checks" }), el("ul", { class: "plain" }, p.checks.map((c) => el("li", { text: c.name + " · " + (c.conclusion || c.status) }))),
        el("h2", { text: "Files" }), el("ul", { class: "plain" }, p.files.map((f) => el("li", { text: f.path + " +" + f.additions + " −" + f.deletions }))),
        el("h2", { text: "Discussion" }), el("ul", { class: "plain" }, p.discussion.map((c) => el("li", { text: c.author + ": " + c.body }))),
        hasGrant("source-control:write") ? [el("h2", { text: "Edit" }), title, body,
          el("button", { type: "button", onclick: () => void wsApi("pulls/" + p.number + "/edit", { method: "POST", body: { project: ws.project, title: title.value, body: body.value } }).then(() => openPull(p.number)).catch((error) => fail(ws, error)), text: "Save changes" }),
          el("button", { type: "button", class: "primary", id: "pr-merge", onclick: () => confirmCard(ws, "Squash and merge #" + p.number + "?", async () => { try { await wsApi("pulls/" + p.number + "/merge", { method: "POST", body: { project: ws.project, method: "squash", confirm: true } }); ws.error = "Merged."; ws.pull = null; await wsLoadTab(); } catch (error) { ws.error = error.message; } phone.render(); }), text: "Merge" })] : null];
    }
    if (!ws.pulls) return [el("p", { class: "muted", role: "status", text: ws.error || "Loading…" })];
    return [el("ul", { class: "tasks", id: "pr-list" }, ws.pulls.map((p) => el("li", {}, el("button", { type: "button", class: "task", onclick: () => void openPull(p.number) }, el("span", { class: "title", text: "#" + p.number + " " + p.title }), el("span", { class: "meta", text: p.state + " · " + p.author + (p.labels.length ? " · " + p.labels.join(", ") : "") })))))];
  }

  phone.registerPage("workspace", {
    label: "Workspace", available: wsAvailable, open: (tab) => wsOpen(tab),
    render: (back) => {
      const tabs = [["files", "Files"], ["review", "Review"], ["git", "Git"], ["terminal", "Terminal"], ["pulls", "Pull requests"]];
      const select = ws.projects && ws.projects.length > 1 ? el("select", { id: "ws-project", "aria-label": "Project", onchange: (event) => { ws.project = event.target.value; ws.path = ""; void wsLoadTab().then(() => phone.render()); } }, ws.projects.map((p) => el("option", { value: p.id, text: p.name, selected: p.id === ws.project }))) : null;
      let content;
      if (!ws.projects) content = [el("p", { class: "muted", role: "status", text: "Loading…" })];
      else if (ws.projects.length === 0) content = [el("p", { class: "notice", text: "No project on your Mac is allowed for this phone. Choose projects in Settings → Remote control." })];
      else content = ws.tab === "files" ? renderFiles() : ws.tab === "review" ? renderReview() : ws.tab === "git" ? renderGit() : ws.tab === "terminal" ? renderTerminal() : renderPulls();
      return [phone.header("Workspace", back), el("main", {}, select,
        el("div", { class: "chips" }, tabs.map(([key, label]) => el("button", { type: "button", class: "chip", "aria-pressed": ws.tab === key ? "true" : "false", "data-tab": key, onclick: () => void wsSetTab(key), text: label }))),
        renderConfirm(ws), ...content, notice(ws))];
    },
  });

  // ── Scheduled tasks (row 3219) ──
  const sc = { data: null, error: "", editing: null, confirm: null };
  const scAvailable = () => !!(state.access && state.access.schedules) && hasGrant("orchestration:operate");
  async function scLoad() { sc.error = ""; try { sc.data = await phone.api("phone/schedules"); } catch (error) { sc.data = { schedules: [], projects: [], models: [] }; sc.error = error.message; } phone.render(); }
  function scForm() {
    const e = sc.editing; const existing = e.schedule;
    const project = el("select", { id: "sc-project", "aria-label": "Project", disabled: !!existing }, sc.data.projects.map((p) => el("option", { value: p.id, text: p.name, selected: existing ? p.id === existing.projectId : false })));
    const title = el("input", { id: "sc-title", placeholder: "Name", maxlength: "200", value: existing ? existing.title : "" });
    const prompt = el("textarea", { id: "sc-prompt", rows: "6", placeholder: "What should it do?" }); prompt.value = existing ? existing.prompt : "";
    const cron = el("input", { id: "sc-cron", placeholder: "Minute hour day month weekday, for example 0 9 * * 1-5", value: existing ? existing.cronExpr : "0 9 * * 1-5" });
    const model = el("select", { id: "sc-model", "aria-label": "Model" }, el("option", { value: "", text: "Project default" }), sc.data.models.map((m) => el("option", { value: m.key, text: m.label, selected: existing && existing.model ? m.key === JSON.stringify([existing.model.providerId, existing.model.modelId]) : false })));
    const branch = el("input", { id: "sc-branch", placeholder: "Optional, for example main", maxlength: "200", autocapitalize: "off", autocorrect: "off", value: existing && existing.baseBranch ? existing.baseBranch : "" });
    const save = async () => {
      const body = { project: existing ? existing.projectId : project.value, title: title.value, prompt: prompt.value, cronExpr: cron.value, model: model.value || null, baseBranch: branch.value.trim() };
      try { await phone.api(existing ? "phone/schedules/" + encodeURIComponent(existing.automationId) : "phone/schedules", { method: "POST", body }); sc.editing = null; await scLoad(); } catch (error) { sc.error = error.message; phone.render(); }
    };
    return el("section", { class: "card", id: "sc-form" }, el("h2", { text: existing ? "Edit scheduled task" : "New scheduled task" }),
      el("label", { for: "sc-project", text: "Project" }), project, el("label", { for: "sc-title", text: "Name" }), title, el("label", { for: "sc-prompt", text: "Prompt" }), prompt,
      el("label", { for: "sc-cron", text: "Schedule (5-field cron)" }), cron, el("label", { for: "sc-model", text: "Model" }), model, el("label", { for: "sc-branch", text: "Base branch" }), branch,
      el("p", { class: "muted small", text: "Runs with the project's default mode and approvals. With a base branch, every run works in its own new worktree made from that branch." }),
      el("div", { class: "row" }, el("button", { type: "button", class: "primary", id: "sc-save", onclick: () => void save(), text: "Save" }), el("button", { type: "button", id: "sc-cancel", onclick: () => { sc.editing = null; phone.render(); }, text: "Cancel" })));
  }
  phone.registerPage("schedules", {
    label: "Scheduled tasks", available: scAvailable, open: () => scLoad(),
    render: (back) => {
      if (!sc.data) return [phone.header("Scheduled tasks", back), el("main", {}, el("p", { class: "muted", role: "status", text: sc.error || "Loading…" }))];
      const rows = sc.data.schedules.map((s) => el("li", {}, el("div", { class: "card", "data-schedule": s.automationId },
        el("p", { class: "title", text: s.title }), el("p", { class: "meta", text: s.projectName + " · " + s.cronExpr + (s.baseBranch ? " · from " + s.baseBranch : "") + (s.enabled ? "" : " · paused") + (s.nextRunAt ? " · next " + new Date(s.nextRunAt).toLocaleString() : "") }),
        s.lastError ? el("p", { class: "notice", text: s.lastError }) : null,
        el("div", { class: "row" },
          el("button", { type: "button", "data-action": "edit", onclick: () => { sc.editing = { schedule: s }; phone.render(); }, text: "Edit" }),
          el("button", { type: "button", "data-action": "toggle", onclick: () => void phone.api("phone/schedules/" + encodeURIComponent(s.automationId), { method: "POST", body: { project: s.projectId, enabled: !s.enabled } }).then(scLoad).catch((error) => { sc.error = error.message; phone.render(); }), text: s.enabled ? "Pause" : "Resume" }),
          el("button", { type: "button", class: "danger", "data-action": "delete", onclick: () => confirmCard(sc, "Delete " + s.title + "?", async () => { try { await phone.api("phone/schedules/" + encodeURIComponent(s.automationId) + "?" + q({ project: s.projectId }), { method: "DELETE" }); } catch (error) { sc.error = error.message; } await scLoad(); }), text: "Delete" })))));
      return [phone.header("Scheduled tasks", back), el("main", {}, renderConfirm(sc), sc.editing ? scForm() : el("button", { type: "button", class: "primary", id: "sc-new", onclick: () => { sc.editing = {}; phone.render(); }, text: "New scheduled task" }),
        rows.length ? el("ul", { class: "tasks", id: "sc-list" }, rows) : el("p", { class: "muted", text: "No scheduled tasks in the allowed projects." }), notice(sc))];
    },
  });

  // ── Settings, diagnostics and client storage (row 3220) ──
  const st = { data: null, diagnostics: null, error: "", storage: [] };
  const stAvailable = () => !!(state.access && state.access.settings) && hasGrant("settings:write");
  async function stLoad() {
    st.error = "";
    try { st.data = await phone.api("phone/settings"); st.diagnostics = (await phone.api("phone/diagnostics")).diagnostics; } catch (error) { st.data = { fields: [], clientStorageKeys: [] }; st.diagnostics = []; st.error = error.message; }
    st.storage = (st.data.clientStorageKeys || []).map((key) => { let size = 0; try { const value = localStorage.getItem(key); size = value ? value.length : 0; } catch {} return { key, size }; });
    phone.render();
  }
  async function stChange(field, value) { try { const done = await phone.api("phone/settings", { method: "POST", body: { key: field.key, value } }); field.value = done.value; st.error = ""; } catch (error) { st.error = error.message; } await stLoad(); }
  function stControl(field) {
    if (field.type === "readonly") return el("span", { class: "muted", text: String(field.value) });
    if (field.locked) return el("span", { class: "muted", "data-locked": "true", text: "Set by your administrator" + (field.value === null ? "" : ": " + String(field.value)) });
    if (field.type === "boolean") { const box = el("input", { type: "checkbox", "data-setting": field.key, checked: field.value === true }); box.addEventListener("change", () => void stChange(field, box.checked)); return box; }
    if (field.type === "enum") { const select = el("select", { "data-setting": field.key }, field.options.map((o) => el("option", { value: o, text: o, selected: o === field.value }))); select.addEventListener("change", () => void stChange(field, select.value)); return select; }
    const input = el("input", { "data-setting": field.key, value: field.value === null ? "" : String(field.value) }); input.addEventListener("change", () => void stChange(field, input.value)); return input;
  }
  phone.registerPage("settings", {
    label: "Settings", available: stAvailable, open: () => stLoad(),
    render: (back) => {
      if (!st.data) return [phone.header("Settings", back), el("main", {}, el("p", { class: "muted", role: "status", text: st.error || "Loading…" }))];
      const groups = new Map(); for (const field of st.data.fields) { if (!groups.has(field.group)) groups.set(field.group, []); groups.get(field.group).push(field); }
      const sections = [...groups].map(([group, fields]) => el("section", { class: "card", "data-group": group }, el("h2", { text: group }), fields.map((field) => el("div", { class: "setting" }, el("label", { text: field.label }), stControl(field)))));
      const copy = async () => { const text = st.diagnostics.map((d) => d.at + " " + d.level + " " + d.line).join("\n"); try { await navigator.clipboard.writeText(text); st.error = "Copied."; } catch { st.error = "Copy is not available here."; } phone.render(); };
      return [phone.header("Settings", back), el("main", {}, ...sections,
        el("section", { class: "card", id: "diagnostics" }, el("h2", { text: "Startup diagnostics (last 7 days)" }),
          st.diagnostics.length === 0 ? el("p", { class: "muted", text: "Nothing recorded." }) : el("ul", { class: "plain" }, st.diagnostics.slice(0, 100).map((d) => el("li", { class: "diag-" + d.level, text: d.at + " · " + d.line }))),
          el("button", { type: "button", id: "diag-copy", onclick: () => void copy(), text: "Copy" })),
        el("section", { class: "card", id: "client-storage" }, el("h2", { text: "This page's stored data" }),
          el("ul", { class: "plain" }, st.storage.map((entry) => el("li", { text: entry.key + " · " + bytes(entry.size) }))),
          el("button", { type: "button", id: "storage-clear", onclick: () => { for (const entry of st.storage) { try { localStorage.removeItem(entry.key); } catch {} } void stLoad(); }, text: "Clear stored drafts and view" }),
          el("p", { class: "muted small", text: "Your pairing token stays; sign out to remove it." })),
        notice(st))];
    },
  });
})();
`;
