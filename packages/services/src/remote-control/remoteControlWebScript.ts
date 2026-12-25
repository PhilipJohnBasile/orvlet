/* eslint-disable max-lines -- the dependency-free phone page script keeps pairing, tasks, replies and resumable uploads together. */
// The phone page's script (specs/remote-control.md, "Phone page"), served as /app.js with a
// `script-src 'self'` policy. Plain browser JavaScript without dependencies. Everything from the
// Mac is inserted with textContent, never as HTML. The token lives in this origin's local storage
// and is sent only in the Authorization header. "New task" starts a task only in a project the Mac
// allows, always in Ask before changes (specs/remote-control.md, "Starting tasks from a paired device").
// "Shared with this device" lists the artifact versions the Mac shared with this device; their text
// is shown as plain text, and a suggested change waits for the owner's Apply on the Mac
// (specs/remote-control-shared-artifacts-row1364.md).
export const REMOTE_CONTROL_APP_JS = String.raw`"use strict";
(() => {
  const TOKEN_KEY = "orvlet-remote-control-token";
  const STATUS_TEXT = { approval: "Needs approval", question: "Needs answer", running: "Running", failed: "Failed", stopped: "Stopped", done: "Done" };
  const STATUS_ORDER = { approval: 0, question: 1, running: 2, failed: 3, stopped: 4, done: 5 };
  const startModelKey = (model) => JSON.stringify([model.provider, model.model]);
  const app = document.getElementById("app");
  const DRAFTS_KEY = "orvlet-remote-control-drafts";
  const VIEW_KEY = "orvlet-remote-control-view";
  const PENDING_KEY = "orvlet-remote-control-pending";
  const readJson = (key, fallback) => { try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; } };
  const writeJson = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} };
  const savedDrafts = readJson(DRAFTS_KEY, {});
  const savedView = readJson(VIEW_KEY, {});
  const savedPending = readJson(PENDING_KEY, []);
  const state = { browserCards: [], browserTabsList: [], browserTabsChrome: "", browserTabId: null, browserTabUrl: "", browserTabType: "", browserTabNotice: "", browserFrame: "", browserTabsLoaded: false, token: null, device: null, host: null, view: "pair", tasks: [], tasksVersion: null, taskId: null, detail: null, detailVersion: null, detailLoop: null, fingerprint: "", notified: new Set(), busy: false, notice: "", drafts: (savedDrafts && typeof savedDrafts === "object" && !Array.isArray(savedDrafts)) ? savedDrafts : {}, formAnswers: {}, formInteractionId: null, formCanAnswer: false, startOptions: null, newProject: "", newModel: "", artifacts: [], artifact: null, artifactId: null, prs: [], prsOfflineAt: null, pr: null, prKey: null, prOfflineAt: null, uploads: [], uploadNotice: "", query: typeof savedView.query === "string" ? savedView.query : "", filter: ["all", "needs", "running", "done"].includes(savedView.filter) ? savedView.filter : "all", projectFilter: typeof savedView.project === "string" ? savedView.project : "", pending: Array.isArray(savedPending) ? savedPending.filter((item) => item && typeof item.taskId === "string" && typeof item.text === "string" && typeof item.clientRequestId === "string").slice(0, 20) : [], shared: "", flushing: false, limits: null, hosts: [], hostId: "local", tasksLoopGen: 0 };
  const saveDrafts = () => writeJson(DRAFTS_KEY, state.drafts);
  const savePending = () => writeJson(PENDING_KEY, state.pending);
  const saveView = () => writeJson(VIEW_KEY, { query: state.query, filter: state.filter, project: state.projectFilter });
  const wideQuery = window.matchMedia ? window.matchMedia("(min-width: 900px)") : null;
  const isWide = () => !!(wideQuery && wideQuery.matches);
  const newRequestId = () => { const bytes = new Uint8Array(12); crypto.getRandomValues(bytes); return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""); };
  const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
  const uploadIds = () => state.uploads.filter((item) => item.complete).map((item) => ({ uploadId: item.uploadId }));

  const readToken = () => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } };
  const writeToken = (value) => { try { value ? localStorage.setItem(TOKEN_KEY, value) : localStorage.removeItem(TOKEN_KEY); } catch {} };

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
  // Hooks for the optional scripts (/extras.js: dictation, device stream, picture-in-picture; /advanced.js: opt-in pages).
  const phone = window.OrvletPhone = { el, state, ApiError, afterRender: null, renderExtra: null, route: null, api: null, render: null, header: null, setHash: null };

  // Cycle host (row 3221): task routes carry the target host; pairing, uploads and this Mac's
  // own pages never do, so they stay on the Mac that served this page.
  const hostScoped = (path) => path === "tasks" || path.startsWith("tasks?") || path.startsWith("tasks/") || path === "start-options" || path.startsWith("start-options?");
  const currentHost = () => state.hosts.find((host) => host.id === state.hostId) || state.hosts[0] || { id: "local", name: (state.host && state.host.name) || "This Mac" };

  async function api(path, options) {
    const init = { method: (options && options.method) || "GET", headers: {}, signal: options && options.signal, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" };
    if (state.token) init.headers.Authorization = "Bearer " + state.token;
    if (options && options.body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(options.body); }
    const scoped = state.hostId !== "local" && hostScoped(path) ? path + (path.includes("?") ? "&" : "?") + "host=" + encodeURIComponent(state.hostId) : path;
    const response = await fetch("/api/v1/" + scoped, init);
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok) {
      if (response.status === 401 && state.token && path !== "pair") forgetDevice("This device is no longer paired. Pair it again.");
      throw new ApiError(response.status, (data && data.error) || "The Mac did not answer.");
    }
    return data;
  }

  // Offline reading (row 3051, specs/remote-control.md "Offline pull requests"): the last answer for each pull request
  // route is kept in this origin's local storage, per paired device, bounded, and shown with when it was saved.
  const OFFLINE_PREFIX = "orvlet-rc-offline:";
  const OFFLINE_MAX_ENTRIES = 60;
  const OFFLINE_MAX_BYTES = 2 * 1024 * 1024;
  const offlineOwner = () => OFFLINE_PREFIX + ((state.device && state.device.id) || readDeviceId() || "device") + ":";
  const readDeviceId = () => { try { return localStorage.getItem(OFFLINE_PREFIX + "device"); } catch { return null; } };
  function offlineRead(path) {
    try { const raw = localStorage.getItem(offlineOwner() + path); return raw ? JSON.parse(raw) : null; } catch { return null; }
  }
  function offlineWrite(path, data) {
    try {
      if (state.device && state.device.id) localStorage.setItem(OFFLINE_PREFIX + "device", state.device.id);
      localStorage.setItem(offlineOwner() + path, JSON.stringify({ savedAt: Date.now(), data }));
      const mine = [];
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (!key || !key.startsWith(offlineOwner())) continue;
        let savedAt = 0; const text = localStorage.getItem(key) || "";
        try { savedAt = JSON.parse(text).savedAt || 0; } catch {}
        mine.push({ key, savedAt, bytes: text.length * 2 });
      }
      mine.sort((a, b) => a.savedAt - b.savedAt);
      let bytes = mine.reduce((sum, entry) => sum + entry.bytes, 0);
      while (mine.length > 1 && (mine.length > OFFLINE_MAX_ENTRIES || bytes > OFFLINE_MAX_BYTES)) { const oldest = mine.shift(); bytes -= oldest.bytes; localStorage.removeItem(oldest.key); }
    } catch {}
  }
  function offlineClear() {
    try { const doomed = []; for (let index = 0; index < localStorage.length; index += 1) { const key = localStorage.key(index); if (key && key.startsWith(OFFLINE_PREFIX)) doomed.push(key); } for (const key of doomed) localStorage.removeItem(key); } catch {}
  }
  // A saved answer is used only when the Mac could not be reached; an answer from the Mac (even an error) is never replaced by it.
  async function cachedGet(path) {
    try {
      const data = await api(path);
      offlineWrite(path, data);
      return { data, savedAt: null };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const saved = offlineRead(path);
      if (!saved) throw new Error("Your Mac cannot be reached and this was not saved on this phone.");
      return { data: saved.data, savedAt: saved.savedAt };
    }
  }
  const requireOnline = () => { if (navigator.onLine === false) throw new Error("Reconnect to do this. Saved pull requests can be read offline; changes need a connection."); };

  function forgetDevice(notice) {
    offlineClear();
    state.token = null; state.device = null; state.hosts = []; state.hostId = "local"; state.tasksLoopGen += 1; writeToken(null);
    stopDetailLoop(); state.view = "pair"; state.notice = notice || ""; render();
  }

  const since = (at) => {
    const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
    if (seconds < 60) return seconds + "s";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return minutes + "m";
    const hours = Math.round(minutes / 60);
    return hours < 48 ? hours + "h" : Math.round(hours / 24) + "d";
  };

  function header(title, back) {
    return el("header", { class: "bar" },
      back ? el("button", { class: "link", type: "button", onclick: back, "aria-label": "Back to tasks", text: "‹ Tasks" }) : el("span", { class: "brand", text: "Orvlet" }),
      el("h1", { text: title }),
      state.device ? el("button", { class: "link", type: "button", onclick: signOut, text: "Sign out" }) : el("span"));
  }

  phone.api = (path, options) => api(path, options);
  phone.render = () => render();
  phone.header = (title, back) => header(title, back);
  phone.setHash = (value) => setHash(value);
  function renderPair() {
    const code = el("input", { id: "code", name: "code", autocomplete: "one-time-code", autocapitalize: "characters", spellcheck: "false", maxlength: "12", required: true, placeholder: "ABCD-EFGH" });
    const name = el("input", { id: "name", name: "name", maxlength: "40", placeholder: "Device name (optional)" });
    const status = el("p", { class: "notice", role: "status", text: state.notice });
    const form = el("form", { class: "card", onsubmit: async (event) => {
      event.preventDefault();
      status.textContent = "Pairing…";
      try {
        const result = await api("pair", { method: "POST", body: { code: code.value, deviceName: name.value } });
        state.token = result.token; state.device = result.device; writeToken(result.token);
        state.notice = ""; await startSession();
      } catch (error) { status.textContent = error.message; }
    } },
      el("label", { for: "code", text: "Pairing code" }), code,
      el("label", { for: "name", text: "Device name" }), name,
      el("button", { class: "primary", type: "submit", text: "Pair" }), status);
    return [header("Pair this device"),
      el("main", {},
        el("p", { text: "On your Mac, open Settings → Remote control → Pair a device, then type the code shown there." }),
        form,
        state.fingerprint ? el("p", { class: "muted small", text: "Certificate fingerprint from the QR code: " + state.fingerprint + ". It should match the one in Settings and in your browser's certificate details." }) : null)];
  }

  function notificationControls() {
    if (!("Notification" in window)) return el("p", { class: "muted small", text: "Notifications are not available in this browser." });
    if (!window.isSecureContext) return el("p", { class: "muted small", text: "This browser does not allow notifications on this page." });
    if (Notification.permission === "granted") return null;
    if (Notification.permission === "denied") return el("p", { class: "muted small", text: "Notifications are blocked for this page." });
    return el("button", { class: "secondary", type: "button", text: "Enable notifications", onclick: async () => { try { await Notification.requestPermission(); } catch {} render(); } });
  }

  const FILTER_LABEL = { all: "All", needs: "Needs you", running: "Running", done: "Done" };
  function matchesFilter(task) {
    if (state.filter === "needs" && task.status !== "approval" && task.status !== "question") return false;
    if (state.filter === "running" && task.status !== "running") return false;
    if (state.filter === "done" && task.status !== "done" && task.status !== "failed" && task.status !== "stopped") return false;
    if (state.projectFilter && task.project !== state.projectFilter) return false;
    const query = state.query.trim().toLowerCase();
    if (query && !((task.title || "").toLowerCase().includes(query) || (task.project || "").toLowerCase().includes(query))) return false;
    return true;
  }

  function taskControls() {
    const projects = [...new Set(state.tasks.map((task) => task.project))].sort();
    if (state.projectFilter && !projects.includes(state.projectFilter)) projects.push(state.projectFilter);
    const search = el("input", { id: "task-search", type: "search", placeholder: "Search tasks", "aria-label": "Search tasks by title or project", autocomplete: "off", maxlength: "100" });
    search.value = state.query;
    search.addEventListener("input", () => { state.query = search.value; saveView(); render(); });
    const project = el("select", { id: "task-project", "aria-label": "Filter by project" }, el("option", { value: "", text: "All projects" }), projects.map((name) => el("option", { value: name, text: name })));
    project.value = state.projectFilter;
    project.addEventListener("change", () => { state.projectFilter = project.value; saveView(); render(); });
    return el("div", { class: "controls" }, search,
      el("div", { class: "chips", role: "group", "aria-label": "Task filter" }, Object.keys(FILTER_LABEL).map((key) =>
        el("button", { type: "button", class: "chip", "data-filter": key, "aria-pressed": state.filter === key ? "true" : "false", text: FILTER_LABEL[key], onclick: () => { state.filter = key; saveView(); render(); } }))),
      project);
  }

  function renderTasks() {
    const groups = new Map();
    const visible = state.tasks.filter(matchesFilter);
    const sorted = [...visible].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.since - a.since);
    for (const task of sorted) {
      const key = (task.remote ? "Remote · " : "") + task.project;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(task);
    }
    const waiting = state.tasks.filter((task) => task.status === "approval" || task.status === "question").length;
    const list = [];
    for (const [project, tasks] of groups) {
      list.push(el("h2", { text: project }));
      list.push(el("ul", { class: "tasks" }, tasks.map((task) => el("li", {},
        el("button", { type: "button", class: "task", onclick: () => openTask(task.taskId) },
          el("span", { class: "title", text: task.title || "Untitled task" }),
          el("span", { class: "meta" },
            el("span", { class: "status status-" + task.status, text: STATUS_TEXT[task.status] || task.status }),
            el("span", { text: " · " + since(task.since) }),
            task.step ? el("span", { text: " · " + task.step }) : null))))));
    }
    const pulls = [
      el("h2", { text: "Pull requests" }),
      state.prsOfflineAt ? el("p", { class: "muted small", id: "prs-offline", text: "Offline: saved " + since(state.prsOfflineAt) + " ago. It refreshes when your Mac is reachable." }) : null,
      el("ul", { class: "tasks", id: "pull-requests" }, state.prs.map((pr) => el("li", {},
        el("button", { type: "button", class: "task", "data-pr-key": pr.key, onclick: () => openPullRequest(pr.key) },
          el("span", { class: "title", text: pr.repository + " #" + pr.number + " " + pr.title }),
          el("span", { class: "meta", text: pr.state + " · " + pr.author + " · " + pr.updatedAt.slice(0, 10) })))))];
    const shared = state.artifacts.length === 0 ? [] : [
      el("h2", { text: "Shared with this device" }),
      el("ul", { class: "tasks", id: "shared-artifacts" }, state.artifacts.map((artifact) => el("li", {},
        el("button", { type: "button", class: "task", "data-artifact-id": artifact.id, onclick: () => openArtifact(artifact.id) },
          el("span", { class: "title", text: artifact.title }),
          el("span", { class: "meta", text: (canSuggest(artifact) ? "View and suggest" : "View") + " · version " + artifact.version.slice(0, 8) })))))];
    const filtered = state.filter !== "all" || state.query.trim() !== "" || state.projectFilter !== "";
    const summary = state.tasks.length === 0 ? "No active or recent tasks on your Mac."
      : filtered ? visible.length + " of " + state.tasks.length + " tasks" : (waiting > 0 ? waiting + " need you" : state.tasks.length + " tasks");
    return [header("Tasks"), listMain(summary, [...browserTabsSection(), ...browserCards(), ...(state.prs.length > 0 ? pulls : []), ...shared], list)];
  }

  function listMain(summary, shared, list) {
    return el("main", { class: "list-pane" },
      state.hosts.length > 1 ? el("p", { class: "muted small", id: "host-current", text: "Host: " + currentHost().name }) : null,
      el("p", { class: "muted", role: "status", id: "task-summary", text: summary }),
      el("div", { class: "row" },
        hasGrant("orchestration:operate") ? el("button", { type: "button", class: "secondary", id: "new-task", text: "New task", onclick: openNew }) : null,
        state.hostId === "local" ? el("button", { type: "button", class: "secondary", id: "open-limits", text: "Provider limits", onclick: openLimits }) : null),
      state.tasks.length > 0 ? taskControls() : null,
      notificationControls(), ...shared, ...list);
  }

  async function loadPullRequests() {
    try {
      const result = await cachedGet("pull-requests");
      state.prs = (result.data.pullRequests || []).slice(0, 100); state.prsOfflineAt = result.savedAt;
    } catch (error) { if (error.status === 404 || error.status === 405) state.prs = []; }
    if (state.view === "tasks") render();
  }


  // A browser tab this device controls on the Mac (row 3055, specs/environment-browser-tabs.md): copy and cut reach this
  // device's clipboard, a page file picker opens this device's picker, a finished download is offered for saving here (its
  // bytes stay on the Mac until accepted) and a popup is reported. The page's audio is never sent.
  const browserSeen = new Set();
  let browserAfter = null;
  const dropBrowserCard = (id) => { state.browserCards = state.browserCards.filter((card) => card.id !== id); render(); };
  const toBase64 = (buffer) => { let binary = ""; const bytes = new Uint8Array(buffer); for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(binary); };
  function handleBrowserEvent(event) {
    if (event.kind === "clipboard") {
      const done = () => { state.browserCards.push({ id: "clip" + event.seq, kind: "note", text: "Copied from the tab on your Mac: " + event.text.slice(0, 80) }); render(); };
      const ask = () => { state.browserCards.push({ id: "clip" + event.seq, kind: "clipboard", text: event.text }); render(); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(event.text).then(done, ask); else ask();
    } else if (event.kind === "file-picker") state.browserCards.push({ id: event.requestId, kind: "picker", multiple: event.multiple });
    else if (event.kind === "download") state.browserCards.push({ id: event.downloadId, kind: "download", name: event.name, size: event.size });
    else if (event.kind === "download-revoked") state.browserCards = state.browserCards.filter((card) => card.id !== event.downloadId);
    else if (event.kind === "popup") { state.browserCards.push({ id: "popup" + event.seq, kind: "note", text: "The page opened a new tab on your Mac." }); void loadBrowserTabs(); }
    render();
  }
  async function answerBrowserPicker(card, fileList) {
    const files = [];
    for (const file of Array.from(fileList || [])) files.push({ name: file.name, mimeType: file.type || "application/octet-stream", base64: toBase64(await file.arrayBuffer()) });
    try { await api("browser/pickers/" + card.id, { method: "POST", body: { files: files.length ? files : null } }); dropBrowserCard(card.id); }
    catch (error) { state.notice = error.message; render(); }
  }
  async function saveBrowserDownload(card) {
    try {
      const response = await fetch("/api/v1/browser/downloads/" + card.id, { headers: { Authorization: "Bearer " + state.token }, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
      if (!response.ok) throw new Error("That download is no longer available on your Mac.");
      const link = document.createElement("a");
      link.href = URL.createObjectURL(await response.blob()); link.download = card.name; document.body.appendChild(link); link.click(); link.remove();
      dropBrowserCard(card.id);
    } catch (error) { state.notice = error.message; render(); }
  }
  async function declineBrowserDownload(card) { try { await api("browser/downloads/" + card.id, { method: "DELETE" }); } catch {} dropBrowserCard(card.id); }
  function browserCards() {
    if (state.browserCards.length === 0) return [];
    return [el("h2", { text: "Browser tab" }), el("div", { id: "browser-cards" }, state.browserCards.map((card) => {
      if (card.kind === "picker") {
        const input = el("input", { type: "file", id: "browser-file", "aria-label": "Choose a file for the page" });
        if (card.multiple) input.multiple = true;
        input.addEventListener("change", () => void answerBrowserPicker(card, input.files));
        return el("section", { class: "card", "data-browser-card": "picker" }, el("p", { text: "The page on your Mac asks for a file." }), input,
          el("button", { type: "button", class: "secondary", id: "browser-file-cancel", text: "Cancel", onclick: () => void answerBrowserPicker(card, []) }));
      }
      if (card.kind === "download") return el("section", { class: "card", "data-browser-card": "download" }, el("p", { text: card.name + " (" + card.size + " bytes) finished downloading on your Mac." }),
        el("div", { class: "row" }, el("button", { type: "button", class: "primary", id: "browser-save", text: "Save to this device", onclick: () => void saveBrowserDownload(card) }), el("button", { type: "button", class: "secondary", text: "Not now", onclick: () => void declineBrowserDownload(card) })));
      if (card.kind === "clipboard") return el("section", { class: "card", "data-browser-card": "clipboard" }, el("p", { text: "Copied in the tab on your Mac. Tap Copy to put it on this device." }), el("pre", { text: card.text.slice(0, 2000) }),
        el("button", { type: "button", class: "primary", text: "Copy", onclick: () => { if (navigator.clipboard) navigator.clipboard.writeText(card.text).then(() => dropBrowserCard(card.id), () => undefined); } }));
      return el("p", { class: "notice", "data-browser-card": "note", text: card.text });
    }))];
  }
  async function browserLoop() {
    for (;;) {
      if (!state.token) return;
      try {
        const result = await api("browser/events" + (browserAfter === null ? "" : "?after=" + browserAfter));
        browserAfter = result.version;
        for (const event of result.events) if (!browserSeen.has(event.seq)) { browserSeen.add(event.seq); handleBrowserEvent(event); }
      } catch (error) {
        if (error.status === 404 || error.status === 403 || error.status === 401) return;
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  }

  // Browser tabs on the Mac (row 3028, specs/environment-browser-tabs.md): tabs belong to the Mac, so every paired
  // device lists the same ones. Watching polls frames; typing and tapping need this device to take control first.
  let browserFrameTimer = null;
  const mayOperateTabs = () => hasGrant("orchestration:operate");
  const watchedTab = () => state.browserTabsList.find((tab) => tab.id === state.browserTabId) || null;
  async function loadBrowserTabs() {
    try {
      const result = await api("browser/tabs");
      state.browserTabsList = Array.isArray(result.tabs) ? result.tabs : [];
      state.browserTabsChrome = typeof result.chrome === "string" ? result.chrome : "";
      state.browserTabsLoaded = true;
      if (state.browserTabId && !watchedTab()) stopWatchingTab();
    } catch (error) {
      if (error.status === 404 || error.status === 403) { state.browserTabsList = []; state.browserTabsLoaded = false; }
    }
    if (state.view === "tasks") render();
  }
  async function loadBrowserFrame() {
    const tabId = state.browserTabId;
    if (!tabId || !state.token) return;
    try {
      const response = await fetch("/api/v1/browser/tabs/" + tabId + "/frame", { headers: { Authorization: "Bearer " + state.token }, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
      if (!response.ok) return;
      const url = URL.createObjectURL(await response.blob());
      if (state.browserFrame) URL.revokeObjectURL(state.browserFrame);
      state.browserFrame = url;
      const img = document.getElementById("browser-tab-frame");
      if (img) {
        // Keep the frame's shape while the next frame loads, so the controls below it do not move.
        img.onload = () => { if (img.naturalWidth > 0) img.style.aspectRatio = img.naturalWidth + "/" + img.naturalHeight; };
        img.src = url;
      }
    } catch {}
  }
  function stopWatchingTab() {
    state.browserTabId = null;
    if (browserFrameTimer) { clearInterval(browserFrameTimer); browserFrameTimer = null; }
    if (state.browserFrame) { URL.revokeObjectURL(state.browserFrame); state.browserFrame = ""; }
  }
  function watchBrowserTab(tabId) {
    stopWatchingTab();
    state.browserTabId = tabId;
    state.browserTabNotice = "";
    void loadBrowserFrame();
    // Only the frame image is refreshed: re-rendering the page would take focus from the type box.
    browserFrameTimer = setInterval(() => { void loadBrowserFrame(); }, 2000);
    render();
  }
  async function browserTabAction(run, after) {
    try { await run(); state.browserTabNotice = ""; if (after) after(); }
    catch (error) { state.browserTabNotice = error.message; }
    await loadBrowserTabs();
    void loadBrowserFrame();
    render();
  }
  function browserTabsSection() {
    if (!state.browserTabsLoaded) return [];
    const mine = state.device && state.device.id;
    const watched = watchedTab();
    const urlInput = el("input", { type: "url", id: "browser-tab-url", "aria-label": "Address to open on your Mac", placeholder: "https://…", value: state.browserTabUrl });
    urlInput.addEventListener("input", () => { state.browserTabUrl = urlInput.value; });
    const parts = [el("h2", { text: "Browser tabs on your Mac" }),
      state.browserTabsChrome && state.browserTabsChrome !== "ready" ? el("p", { class: "muted small", id: "browser-tabs-chrome", text: state.browserTabsChrome === "missing" ? "The first tab downloads a browser on your Mac." : "Browser on your Mac: " + state.browserTabsChrome }) : null,
      el("ul", { class: "tasks", id: "browser-tab-list" }, state.browserTabsList.map((tab) => el("li", {},
        el("button", { type: "button", class: "task", "data-tab-id": tab.id, onclick: () => watchBrowserTab(tab.id) },
          el("span", { class: "title", text: tab.title || tab.url || "Tab" }),
          el("span", { class: "meta", text: (tab.openedBy === "agent" ? "Opened by an agent" : "Opened by a device") + (tab.controller ? (tab.controller === mine ? " · controlled by this device" : " · controlled by another device") : "") + (tab.url ? " · " + tab.url : "") }))))),
      state.browserTabsList.length === 0 ? el("p", { class: "muted small", id: "browser-tabs-empty", text: "No browser tabs are open on your Mac." }) : null,
      el("button", { type: "button", class: "secondary", id: "browser-tabs-refresh", text: "Refresh tabs", onclick: () => void loadBrowserTabs() })];
    if (mayOperateTabs()) parts.push(el("div", { class: "row" }, urlInput, el("button", { type: "button", class: "primary", id: "browser-tab-open", text: "Open tab", onclick: () => void browserTabAction(async () => {
        const opened = await api("browser/tabs", { method: "POST", body: { url: state.browserTabUrl.trim() } });
        state.browserTabUrl = "";
        if (opened && opened.id) state.browserTabId = opened.id;
      }, () => { if (state.browserTabId) watchBrowserTab(state.browserTabId); }) })));
    if (watched) {
      const typeInput = el("input", { type: "text", id: "browser-tab-type", "aria-label": "Text to type in the tab", value: state.browserTabType });
      typeInput.addEventListener("input", () => { state.browserTabType = typeInput.value; });
      const frame = el("img", { id: "browser-tab-frame", alt: "The tab on your Mac" });
      if (state.browserFrame) frame.src = state.browserFrame;
      frame.addEventListener("click", (event) => {
        if (!mayOperateTabs()) return;
        const rect = frame.getBoundingClientRect();
        const x = Math.round((event.clientX - rect.left) / Math.max(1, rect.width) * (frame.naturalWidth || rect.width));
        const y = Math.round((event.clientY - rect.top) / Math.max(1, rect.height) * (frame.naturalHeight || rect.height));
        void browserTabAction(() => api("browser/tabs/" + watched.id + "/input", { method: "POST", body: { kind: "click", x, y } }));
      });
      parts.push(el("section", { class: "card", id: "browser-tab-watch" },
        el("p", { class: "small", id: "browser-tab-status", text: "Watching: " + (watched.title || watched.url || "Tab") + (watched.controller === mine ? " (this device controls it)" : watched.controller ? " (another device controls it)" : "") }),
        frame,
        state.browserTabNotice ? el("p", { class: "notice", id: "browser-tab-notice", text: state.browserTabNotice }) : null,
        mayOperateTabs() ? el("div", { class: "row" },
          watched.controller === mine
            ? el("button", { type: "button", class: "secondary", id: "browser-tab-release", text: "Release control", onclick: () => void browserTabAction(() => api("browser/tabs/" + watched.id + "/control", { method: "POST", body: { action: "release" } })) })
            : el("button", { type: "button", class: "primary", id: "browser-tab-take", text: "Take control", onclick: () => void browserTabAction(() => api("browser/tabs/" + watched.id + "/control", { method: "POST", body: { action: "take" } })) }),
          el("button", { type: "button", class: "secondary", id: "browser-tab-close-tab", text: "Close tab", onclick: () => void browserTabAction(() => api("browser/tabs/" + watched.id, { method: "DELETE" }), () => stopWatchingTab()) })) : null,
        mayOperateTabs() ? el("div", { class: "row" }, typeInput, el("button", { type: "button", class: "secondary", id: "browser-tab-send", text: "Type", onclick: () => void browserTabAction(async () => { await api("browser/tabs/" + watched.id + "/input", { method: "POST", body: { kind: "text", text: state.browserTabType } }); state.browserTabType = ""; }) })) : null));
    }
    return [el("section", { id: "browser-tabs" }, ...parts)];
  }

  function renderPullRequest() {
    const back = () => { state.view = "tasks"; state.pr = null; state.prKey = null; state.notice = ""; void loadPullRequests(); render(); };
    const pr = state.pr;
    if (!pr) return [header("Pull request", back), el("main", {}, el("p", { class: "muted", role: "status", id: "pr-status", text: state.notice || "Loading…" }))];
    return [header(pr.repository + " #" + pr.number, back), el("main", {},
      state.prOfflineAt ? el("p", { class: "notice", id: "pr-offline", text: "Offline: saved " + since(state.prOfflineAt) + " ago. Submitting a review or an action needs a connection." }) : null,
      el("h2", { text: pr.title }),
      el("p", { class: "muted small", text: pr.state + " · " + pr.author + " · updated " + pr.updatedAt.slice(0, 10) }),
      pr.guide ? el("pre", { class: "card", id: "pr-guide", text: pr.guide }) : null,
      pr.body ? el("pre", { class: "card", id: "pr-body", text: pr.body }) : null,
      el("h2", { text: "Files (" + pr.files.length + ")" }),
      el("ul", { class: "muted small", id: "pr-files" }, pr.files.map((file) => el("li", { text: file.path + " · +" + file.additions + " −" + file.deletions }))),
      ...pr.diffPages.map((page, index) => el("pre", { class: "card", "data-diff-page": String(index + 1), text: page })),
      el("p", { class: "notice", role: "status", id: "pr-status", text: state.notice }))];
  }

  async function openPullRequest(key) {
    stopDetailLoop();
    state.view = "pr"; state.prKey = key; state.pr = null; state.prOfflineAt = null; state.notice = ""; render();
    try { const result = await cachedGet("pull-requests/" + encodeURIComponent(key)); state.pr = result.data; state.prOfflineAt = result.savedAt; }
    catch (error) { state.notice = error.message; }
    if (state.view === "pr") render();
  }

  window.addEventListener("online", () => {
    if (!state.token) return;
    if (state.view === "tasks") void loadPullRequests();
    if (state.view === "pr" && state.prKey) void openPullRequest(state.prKey);
  });

  const SUGGESTION_TEXT = { pending: "Waiting for your Mac", applied: "Applied on your Mac", discarded: "Discarded on your Mac", stale: "Not applied: the artifact changed on your Mac", expired: "Not answered in time", failed: "Could not be applied" };

  function canSuggest(artifact) {
    return artifact.access === "suggest" && hasGrant("orchestration:operate");
  }

  function renderArtifact() {
    const back = () => { state.view = "tasks"; state.artifact = null; state.artifactId = null; state.notice = ""; void loadArtifacts(); render(); };
    const artifact = state.artifact;
    if (!artifact) return [header("Shared artifact", back), el("main", {}, el("p", { class: "muted", role: "status", id: "artifact-status", text: state.notice || "Loading…" }))];
    const editor = canSuggest(artifact) ? el("textarea", { id: "suggestion", rows: "10", maxlength: "12000", "aria-label": "Suggested text" }) : null;
    if (editor) { editor.value = state.drafts.suggestion !== undefined ? state.drafts.suggestion : artifact.text; editor.addEventListener("input", () => { state.drafts.suggestion = editor.value; }); }
    return [header(artifact.title, back), el("main", {},
      el("p", { class: "muted small", text: "Version " + artifact.version.slice(0, 8) + (canSuggest(artifact) ? " · you can suggest a change; your Mac decides" : " · view only") }),
      el("pre", { class: "card", id: "artifact-text", text: artifact.text }),
      editor ? el("section", { class: "card" }, editor,
        el("button", { type: "button", class: "primary", id: "suggest", disabled: state.busy, text: "Suggest change", onclick: () => suggest(editor.value) })) : null,
      artifact.suggestions && artifact.suggestions.length ? el("ul", { class: "muted small", id: "suggestions" }, artifact.suggestions.map((item) => el("li", { "data-status": item.status, text: (SUGGESTION_TEXT[item.status] || item.status) + (item.message ? " · " + item.message : "") }))) : null,
      el("p", { class: "notice", role: "status", id: "artifact-status", text: state.notice }))];
  }

  async function loadArtifacts() {
    try { const result = await api("artifacts"); state.artifacts = result.artifacts || []; } catch (error) { if (error.status === 404 || error.status === 405) state.artifacts = []; }
    if (state.view === "tasks") render();
  }

  async function openArtifact(id) {
    stopDetailLoop();
    state.view = "artifact"; state.artifactId = id; state.artifact = null; state.notice = ""; delete state.drafts.suggestion; render();
    try { state.artifact = await api("artifacts/" + encodeURIComponent(id)); } catch (error) { state.notice = error.message; }
    if (state.view === "artifact") render();
  }

  async function suggest(text) {
    const artifact = state.artifact;
    if (!artifact || !canSuggest(artifact) || state.busy) return;
    state.busy = true; state.notice = "Sending…"; render();
    try {
      await api("artifacts/" + encodeURIComponent(artifact.id) + "/suggestions", { method: "POST", body: { baseVersion: artifact.version, text } });
      state.notice = "Sent. Your Mac shows it for review.";
      delete state.drafts.suggestion;
      try { state.artifact = await api("artifacts/" + encodeURIComponent(artifact.id)); } catch {}
    } catch (error) { state.notice = error.message; }
    state.busy = false; render();
  }

  // Provider limits (row 3163): read-only; the Mac reports what the providers last told it, refreshed on request.
  const fmtCount = (value) => Number(value).toLocaleString("en-US");
  function limitLine(window) {
    const parts = [];
    if (window.remaining !== undefined && window.limit !== undefined) parts.push(fmtCount(window.remaining) + " of " + fmtCount(window.limit) + " left");
    else if (window.remaining !== undefined) parts.push(fmtCount(window.remaining) + " left");
    else if (window.limit !== undefined) parts.push("limit " + fmtCount(window.limit));
    if (window.resetAt) { const at = new Date(window.resetAt); if (!Number.isNaN(at.getTime())) parts.push("resets " + at.toLocaleString()); }
    const label = window.name.replace(/-/gu, " ");
    return label.charAt(0).toUpperCase() + label.slice(1) + ": " + (parts.join(" · ") || "no values reported");
  }
  function renderLimits() {
    const back = () => { setHash("#/tasks"); state.view = "tasks"; state.notice = ""; render(); };
    const providers = state.limits;
    return [header("Provider limits", back), el("main", {},
      el("p", { class: "muted small", text: "What your Mac last learned from each provider. Nothing is requested from a provider by this page." }),
      el("div", { class: "row" }, el("button", { type: "button", class: "secondary", id: "refresh-limits", disabled: state.busy, text: state.busy ? "Refreshing…" : "Refresh", onclick: () => loadLimits(true) })),
      providers === null ? el("p", { class: "muted", role: "status", id: "limits-status", text: state.notice || "Loading…" })
        : providers.length === 0 ? el("p", { class: "muted", role: "status", id: "limits-status", text: "No provider has reported limits to your Mac yet. Local models usually report none." })
        : el("ul", { class: "plain", id: "limits-list" }, providers.map((provider) => el("li", { class: "card", "data-provider": provider.provider },
            el("h2", { text: provider.provider }),
            el("p", { class: "muted small", text: "Reported " + new Date(provider.observedAt).toLocaleString() }),
            ...provider.windows.map((window) => el("p", { class: "limit-window", text: limitLine(window) })),
            provider.retryAfterAt ? el("p", { class: "muted small", text: "Retry after " + new Date(provider.retryAfterAt).toLocaleString() }) : null))),
      state.notice && providers !== null ? el("p", { class: "notice", role: "status", text: state.notice }) : null)];
  }
  async function loadLimits(refresh) {
    state.busy = refresh === true; state.notice = ""; render();
    try { const result = await api("limits" + (refresh ? "?refresh=1" : "")); state.limits = result.providers || []; }
    catch (error) { state.notice = error.message; if (state.limits === null) state.limits = []; }
    state.busy = false; if (state.view === "limits") render();
  }
  function openLimits() {
    stopDetailLoop(); setHash("#/limits");
    state.view = "limits"; state.limits = null; state.notice = ""; render();
    void loadLimits(false);
  }

  // Pinned projects come first (Main sorts them), with the Mac's icon: an emoji, or the monogram letters.
  function projectLabel(item) {
    const icon = item.icon ? (item.icon.kind === "emoji" ? item.icon.value : item.icon.kind === "image" ? "[" + item.name.slice(0, 1).toUpperCase() + "]" : "[" + (item.icon.text || item.name.slice(0, 1)).toUpperCase() + "]") : "";
    return (item.pinned ? "Pinned · " : "") + (icon ? icon + " " : "") + (item.remote ? "Remote · " : "") + item.name;
  }

  function renderNew() {
    const options = state.startOptions;
    const back = closeTask;
    if (!options) return [header("New task", back), el("main", {}, el("p", { class: "muted", role: "status", text: state.notice || "Loading…" }))];
    if (options.projects.length === 0) {
      return [header("New task", back), el("main", {},
        el("p", { class: "notice", role: "status", text: "No project on your Mac allows new tasks from this device. On your Mac, open Settings → Remote control to choose projects." }))];
    }
    if (!options.projects.some((project) => project.id === state.newProject)) state.newProject = options.projects[0].id;
    const project = el("select", { id: "new-project", "aria-label": "Project" },
      options.projects.map((item) => el("option", { value: item.id, text: projectLabel(item) })));
    project.value = state.newProject;
    // An option cannot show a picture, so a chosen image icon is drawn beside the picker.
    const iconPreview = el("img", { class: "project-icon", alt: "", width: "32", height: "32", "data-testid": "phone-project-icon" });
    const syncIcon = () => {
      const chosen = options.projects.find((item) => item.id === project.value);
      if (chosen && chosen.icon && chosen.icon.kind === "image") { iconPreview.src = chosen.icon.dataUrl; iconPreview.hidden = false; } else { iconPreview.removeAttribute("src"); iconPreview.hidden = true; }
    };
    syncIcon();
    project.addEventListener("change", () => { state.newProject = project.value; syncIcon(); });
    const selectedModelMissing = state.newModel !== "" && !options.models.some((item) => startModelKey(item) === state.newModel);
    const model = el("select", { id: "new-model", "aria-label": "Model" },
      el("option", { value: "", text: "Project default" }),
      selectedModelMissing ? el("option", { value: state.newModel, disabled: true, text: "Selected model is no longer available" }) : null,
      options.models.map((item) => el("option", { value: startModelKey(item), text: item.label })));
    model.value = state.newModel;
    model.addEventListener("change", () => {
      state.newModel = model.value;
      state.notice = "";
      const notice = app.querySelector(".notice[role=status]");
      if (notice) notice.textContent = "";
    });
    const prompt = draftField("prompt", "What should the task do?");
    return [header("New task", back), el("main", {},
      el("section", { class: "card" },
        el("label", { for: "new-project", text: "Project" }), iconPreview, project,
        el("label", { for: "prompt", text: "Prompt" }), prompt,
        el("label", { for: "new-files", class: "muted small", text: "Attach images or files (up to ten)" }),
        el("input", { id: "new-files", type: "file", multiple: true, onchange: (event) => chooseFiles(event.target.files) }),
        renderUploads(),
        el("label", { for: "new-model", text: "Model" }), model,
        el("p", { class: "muted small", text: "Runs in Ask before changes: the task asks before editing files or running commands." }),
        el("button", { type: "button", class: "primary", id: "start-task", disabled: state.busy || state.uploads.some((item) => !item.complete), text: "Start task", onclick: () => startTask(prompt.value) })),
      el("p", {
        class: "notice",
        role: "status",
        text: selectedModelMissing
          ? "The selected model is no longer available. Choose another model or Project default."
          : state.notice,
      }))];
  }

  async function openNew() {
    if (!hasGrant("orchestration:operate")) { closeTask(); return; }
    stopDetailLoop();
    setHash("#/new");
    state.view = "new"; state.startOptions = null; state.notice = ""; render();
    try { state.startOptions = await api("start-options"); } catch (error) { state.notice = error.message; }
    if (state.view === "new") render();
  }

  async function startTask(text) {
    if (!text.trim() || state.busy) return;
    const options = state.startOptions;
    const chosen = options.models.find((item) => startModelKey(item) === state.newModel) || null;
    if (state.newModel !== "" && !chosen) {
      state.notice = "The selected model is no longer available. Choose another model or Project default.";
      render();
      return;
    }
    const body = { projectId: state.newProject, prompt: text };
    if (chosen) body.model = { provider: chosen.provider, model: chosen.model };
    if (state.uploads.length > 0) body.uploads = uploadIds();
    state.busy = true; state.notice = "Starting…"; render();
    try {
      const result = await api("tasks", { method: "POST", body });
      state.busy = false;
      if (result.outcome === "done" && result.taskId) { delete state.drafts.prompt; saveDrafts(); state.uploads = []; state.uploadNotice = ""; openTask(result.taskId, 15); return; }
      state.notice = result.message || "Your Mac could not start the task.";
    } catch (error) { state.busy = false; state.notice = error.message; }
    render();
  }

  function renderItem(item) {
    if (item.kind === "tool") return el("li", { class: "tool" }, el("span", { class: "tool-name", text: item.tool }), item.subject ? el("code", { text: item.subject }) : null, el("span", { class: "muted", text: " " + item.status }));
    return el("li", { class: item.kind }, el("div", { class: "bubble", text: item.text || (item.streaming ? "…" : "") }));
  }

  function actionButton(label, className, body, confirmText) {
    return el("button", { type: "button", class: className, disabled: state.busy, text: label, onclick: () => act(body, confirmText) });
  }

  function renderChildThreadBadge(childThread) {
    if (!childThread) return null;
    const text = "Child thread · " + childThread.agentType + (childThread.description ? " — " + childThread.description : "");
    return el("p", { class: "muted small", id: "child-thread-badge", "data-child-thread-id": childThread.childSessionId, text });
  }

  function renderStructuredForm(pending, answer) {
    const questions = pending.structuredQuestions || [];
    const fields = questions.map((entry, qIndex) => {
      const picked = state.formAnswers[entry.question] || [];
      return el("fieldset", { class: "question-group", "data-question-index": String(qIndex) },
        el("legend", { text: entry.header ? entry.header + " — " + entry.question : entry.question }),
        entry.options.map((option, oIndex) => {
          const inputId = "q-" + qIndex + "-o-" + oIndex;
          const checked = picked.includes(option.value);
          return el("label", { class: "row small", for: inputId },
            el("input", {
              id: inputId,
              type: entry.multiSelect ? "checkbox" : "radio",
              name: "q-" + qIndex,
              value: option.value,
              checked,
              onchange: (event) => {
                if (entry.multiSelect) {
                  const next = new Set(state.formAnswers[entry.question] || []);
                  if (event.target.checked) next.add(option.value); else next.delete(option.value);
                  state.formAnswers[entry.question] = [...next];
                } else {
                  state.formAnswers[entry.question] = [option.value];
                }
                render();
              },
            }),
            el("span", { text: option.label + (option.description ? " — " + option.description : "") }));
        }));
    });
    const allAnswered = questions.length > 0 && questions.every((entry) => (state.formAnswers[entry.question] || []).length > 0);
    return [
      ...fields,
      answer,
      el("label", { for: "answer-files", class: "muted small", text: "Attach images or files (optional, up to ten)" }),
      el("input", { id: "answer-files", type: "file", multiple: true, onchange: (event) => chooseFiles(event.target.files) }),
      renderUploads(),
      el("button", {
        type: "button",
        class: "primary",
        id: "send-structured-answer",
        disabled: state.busy || !allAnswered || state.uploads.some((item) => !item.complete),
        text: "Submit answers",
        onclick: () => act({
          action: "answer",
          interactionId: pending.interactionId,
          answers: { ...state.formAnswers },
          ...(answer.value.trim() ? { text: answer.value } : {}),
          ...(state.uploads.length > 0 ? { uploads: uploadIds() } : {}),
        }),
      }),
    ];
  }

  function renderPending(detail) {
    const pending = detail.pending;
    if (!pending) return null;
    const canOperate = hasGrant("orchestration:operate");
    const readOnlyNotice = () => el("p", { class: "notice", id: "read-only-pending", text: "This phone has read-only access. Respond on your Mac." });
    if (pending.kind === "approval") {
      const envLink = pending.approvalCategory === "environment_link";
      return el("section", { class: "card pending", "aria-label": envLink ? "Link another environment" : "Waiting for approval", ...(envLink ? { "data-card-kind": "environment_link" } : {}) },
        envLink ? el("p", { class: "muted small", id: "environment-link-badge", text: "Link another environment" }) : null,
        renderChildThreadBadge(pending.childThread),
        el("h2", { text: pending.title }),
        pending.subject ? el("pre", { text: pending.subject }) : null,
        canOperate && pending.needsMac ? el("p", { class: "notice", text: "Approve on your Mac. This request needs to be approved there." }) : null,
        canOperate ? el("div", { class: "row" },
          pending.canApprove ? actionButton("Approve once", "primary", { action: "approve", interactionId: pending.interactionId }) : null,
          pending.canDeny ? actionButton("Deny", "secondary", { action: "deny", interactionId: pending.interactionId }) : null) : readOnlyNotice());
    }
    if (pending.questionKind === "secret") {
      return el("section", { class: "card pending", id: "secret-request-card", "data-card-kind": "secret", "aria-label": "Secret request" },
        renderChildThreadBadge(pending.childThread),
        el("h2", { text: "Secret request" }),
        el("p", { text: pending.prompt }),
        el("p", { class: "notice", id: "secret-mac-only-notice", text: "Secrets are never sent from a phone. Enter this secret on your Mac." }));
    }
    // Row 3203: answering needs this device's Answer agent questions grant, re-checked by Main on every request.
    const granted = !!(state.access && state.access.answerQuestions);
    const heading = pending.questionKind === "environment_link" ? "Link another environment" : "Question";
    const cardKind = pending.questionKind || (pending.canAnswerForm ? "structured" : "plain");
    const structured = pending.canAnswerForm && Array.isArray(pending.structuredQuestions) && pending.structuredQuestions.length > 0;
    if (!canOperate || (structured && !granted)) {
      return el("section", { class: "card pending", "data-card-kind": cardKind, "aria-label": heading },
        renderChildThreadBadge(pending.childThread),
        el("h2", { text: heading }), el("p", { text: pending.prompt }),
        (pending.structuredQuestions || []).map((question) => el("section", {},
          el("h3", { text: question.question }),
          el("ul", {}, question.options.map((option) =>
            el("li", { text: option.label + (option.description ? " — " + option.description : "") }))))),
        !canOperate ? readOnlyNotice() : el("p", { class: "notice", id: "answer-grant-notice", text: "This device may not answer questions. On your Mac, open Settings → Remote control → Phone pages to allow it, or answer on your Mac." }));
    }
    const answer = draftField("answer", pending.canAnswerForm ? "Optional note" : "Your answer");
    if (structured) {
      return el("section", { class: "card pending", "data-card-kind": cardKind, "aria-label": heading },
        renderChildThreadBadge(pending.childThread),
        el("h2", { text: heading }), el("p", { text: pending.prompt }),
        renderStructuredForm(pending, answer));
    }
    const mayAnswer = pending.canAnswer && granted;
    return el("section", { class: "card pending", "data-card-kind": cardKind, "aria-label": heading },
      renderChildThreadBadge(pending.childThread),
      el("h2", { text: heading }), el("p", { text: pending.prompt }),
      mayAnswer ? [
        answer,
        el("label", { for: "answer-files", class: "muted small", text: "Attach images or files (optional, up to ten)" }),
        el("input", { id: "answer-files", type: "file", multiple: true, onchange: (event) => chooseFiles(event.target.files) }),
        renderUploads(),
        el("button", {
          type: "button",
          class: "primary",
          id: "send-answer",
          disabled: state.busy || state.uploads.some((item) => !item.complete),
          text: "Send answer",
          onclick: () => act({
            action: "answer",
            interactionId: pending.interactionId,
            text: answer.value,
            ...(state.uploads.length > 0 ? { uploads: uploadIds() } : {}),
          }),
        }),
      ]
        : pending.canAnswer ? el("p", { class: "notice", id: "answer-grant-notice", text: "This device may not answer questions. On your Mac, open Settings → Remote control → Phone pages to allow it, or answer on your Mac." })
        : el("p", { class: "notice", text: "Answer this question on your Mac." }));
  }

  function uploadSummary(item) {
    if (item.complete) return item.fileName + " ready";
    if (item.status === "failed") return item.fileName + " could not be uploaded. Choose it again.";
    return item.fileName + " " + Math.round((item.progress / item.size) * 100) + "%";
  }

  function renderUploads() {
    if (state.uploads.length === 0 && !state.uploadNotice) return null;
    return el("section", { class: "card", id: "upload-status" },
      el("p", { class: "muted small", text: state.uploadNotice || "Attaching files" }),
      el("ul", { class: "muted small" }, state.uploads.map((item) =>
        el("li", { "data-upload-id": item.uploadId, "data-offset": String(item.progress), "data-complete": item.complete ? "true" : "false", text: uploadSummary(item) }))));
  }

  let uploadController = null;
  function clearUploads() {
    if (uploadController) {
      uploadController.abort();
      uploadController = null;
      state.busy = false;
    }
    state.uploads = [];
    state.uploadNotice = "";
  }

  async function uploadOne(file, uploads, signal) {
    const begun = await api("uploads", { signal, method: "POST", body: { fileName: file.name, mime: file.type || "application/octet-stream", size: file.size } });
    const item = { uploadId: begun.uploadId, fileName: file.name, size: begun.size, progress: begun.offset, complete: false, status: "uploading" };
    if (state.uploads !== uploads) return;
    uploads.push(item);
    render();
    let offset = begun.offset;
    let failures = 0;
    while (offset < file.size) {
      if (state.uploads !== uploads) return;
      const end = Math.min(offset + UPLOAD_CHUNK_BYTES, file.size);
      try {
        const response = await fetch("/api/v1/uploads/" + encodeURIComponent(item.uploadId), {
          method: "PATCH", signal,
          headers: { Authorization: "Bearer " + state.token, "Content-Type": "application/octet-stream", "Upload-Offset": String(offset) },
          body: file.slice(offset, end),
          cache: "no-store",
          credentials: "omit",
        });
        if (response.status === 409) {
          const body = await response.json().catch(() => null);
          if (body && typeof body.offset === "number") { offset = body.offset; item.progress = offset; render(); continue; }
          throw new Error("The Mac refused the chunk.");
        }
        if (!response.ok) {
          const body = await response.json().catch(() => null);
          throw new Error((body && body.error) || "The Mac did not accept the chunk.");
        }
        const result = await response.json();
        offset = result.offset;
        item.progress = offset;
        item.complete = result.complete === true;
        failures = 0;
        render();
      } catch (error) {
        if (state.uploads !== uploads) return;
        failures += 1;
        if (failures > 8) { item.status = "failed"; state.uploadNotice = "The connection dropped too many times. Choose the file again."; render(); return; }
        state.uploadNotice = "Connection dropped. Resuming from the last byte the Mac saved…";
        render();
        await pause(Math.min(5000, 500 * failures), signal);
        if (state.uploads !== uploads) return;
        try {
          const status = await api("uploads/" + encodeURIComponent(item.uploadId), { signal });
          if (state.uploads !== uploads) return;
          offset = status.offset;
          item.progress = status.offset;
          item.complete = status.complete === true;
          state.uploadNotice = "";
          render();
        } catch (statusError) {
          if (state.uploads !== uploads) return;
          if (statusError.status === 401) throw statusError;
          item.status = "failed";
          state.uploadNotice = statusError.message || "The Mac no longer has that upload.";
          render();
          return;
        }
      }
    }
    if (state.uploads !== uploads) return;
    item.complete = true;
    item.progress = file.size;
    item.status = "complete";
    state.uploadNotice = "";
    render();
  }

  async function chooseFiles(files) {
    const chosen = [...(files || [])].slice(0, 10);
    if (chosen.length === 0 || state.busy) return;
    state.busy = true; state.uploadNotice = "Starting…"; render();
    const uploads = state.uploads;
    const controller = new AbortController();
    uploadController = controller;
    try {
      for (const file of chosen) {
        if (state.uploads !== uploads) break;
        await uploadOne(file, uploads, controller.signal);
      }
    } catch (error) {
      if (state.uploads === uploads) state.uploadNotice = error.message || "The file could not be uploaded.";
    } finally {
      if (uploadController === controller) {
        uploadController = null;
        state.busy = false;
        render();
      }
    }
  }

  const PLAN_MARK = { pending: "☐ ", inProgress: "▶ ", completed: "☑ " };
  const AGENT_STATE = { running: "running", waiting: "waiting", blocked: "blocked" };
  function renderOverview(detail) {
    const plan = detail.plan || [];
    const agents = detail.subagents || [];
    const queued = detail.queuedMessages || 0;
    if (!detail.proposedPlan && plan.length === 0 && agents.length === 0 && queued === 0) return null;
    return el("section", { class: "card overview", id: "task-overview", "aria-label": "Plan, subagents and queue (read only)" },
      detail.proposedPlan ? el("div", { id: "overview-proposed-plan" }, el("h2", { text: "Proposed plan" }), el("pre", { text: detail.proposedPlan })) : null,
      plan.length ? el("div", { id: "overview-plan" }, el("h2", { text: "Plan" }), el("ul", { class: "plain" }, plan.map((item) => el("li", { "data-status": item.status, text: PLAN_MARK[item.status] + item.text })))) : null,
      agents.length ? el("div", { id: "overview-subagents" }, el("h2", { text: "Subagents" }), el("ul", { class: "plain" }, agents.map((agent) => el("li", { "data-status": agent.status, text: agent.name + " · " + AGENT_STATE[agent.status] })))) : null,
      queued ? el("p", { class: "muted small", id: "overview-queued", text: queued + (queued === 1 ? " message" : " messages") + " waiting in the queue" }) : null);
  }

  function renderTask() {
    const detail = state.detail;
    const summary = state.tasks.find((task) => task.taskId === state.taskId);
    const title = (detail && detail.title) || (summary && summary.title) || "Task";
    if (!detail) return [header(title, closeTask), el("main", {}, el("p", { class: "muted", role: "status", text: state.notice || "Loading…" }))];
    const reply = draftField("reply", "Reply to this task");
    const waiting = state.pending.filter((item) => item.taskId === state.taskId);
    return [header(title, closeTask), el("main", {},
      el("p", { class: "muted", role: "status" }, el("span", { class: "status status-" + detail.status, text: STATUS_TEXT[detail.status] }), state.notice ? " · " + state.notice : ""),
      detail.olderItemsOmitted ? el("p", { class: "muted small", text: "Earlier messages are on your Mac." }) : null,
      renderOverview(detail),
      el("ol", { class: "transcript", "aria-live": "polite" }, detail.items.map(renderItem)),
      renderPending(detail),
      hasGrant("orchestration:operate") && detail.canStop ? el("div", { class: "row" }, actionButton("Stop", "danger", { action: "stop" }, "Stop this task?")) : null,
      waiting.length ? el("section", { class: "card", id: "pending-replies", "aria-label": "Replies waiting to send" }, waiting.map((item) => el("div", { class: "pending-reply", "data-request-id": item.clientRequestId },
        el("p", { class: "muted small", text: "Waiting to send" }), el("p", { text: item.text }),
        el("button", { type: "button", class: "secondary", text: "Cancel", onclick: () => { dropPending(item, "Waiting reply cancelled."); render(); } })))) : null,
      hasGrant("orchestration:operate") && detail.canReply ? el("section", { class: "card" },
        reply,
        el("label", { for: "reply-files", class: "muted small", text: "Attach images or files (up to 1 GiB each)" }),
        el("input", { id: "reply-files", type: "file", multiple: true, onchange: (event) => chooseFiles(event.target.files) }),
        renderUploads(),
        el("button", {
          type: "button",
          class: "primary",
          disabled: state.busy || state.uploads.some((item) => !item.complete),
          text: "Send",
          onclick: () => act({
            action: "reply",
            text: reply.value.trim() || (state.uploads.length > 0 ? "Attached from a paired device." : ""),
            ...(state.uploads.length > 0 ? { uploads: uploadIds() } : {}),
          }),
        })) : null)];
  }

  const answerKey = (detail) => detail && detail.pending && detail.pending.kind === "question"
    ? "answer:" + JSON.stringify([state.device && state.device.id, state.hostId, state.taskId, detail.pending.interactionId])
    : null;
  const canAnswerQuestion = (detail) => {
    const pending = detail && detail.pending;
    if (!pending || pending.kind !== "question" || pending.questionKind === "secret" || !hasGrant("orchestration:operate")) return false;
    const structured = pending.canAnswerForm && Array.isArray(pending.structuredQuestions) && pending.structuredQuestions.length > 0;
    return !!(state.access && state.access.answerQuestions) && (structured || !!pending.canAnswer);
  };
  function updateDetail(detail, grantChanged = false) {
    const key = answerKey(detail);
    const canAnswer = canAnswerQuestion(detail);
    const permissionChanged = key !== null && (canAnswer !== state.formCanAnswer || (grantChanged && (state.formCanAnswer || canAnswer)));
    if (key !== state.formInteractionId || permissionChanged) {
      state.formInteractionId = key;
      state.formCanAnswer = canAnswer;
      state.formAnswers = {};
      clearUploads();
    }
    state.detail = detail;
  }
  const draftKey = (id) => id === "answer" ? answerKey(state.detail) : id === "reply" && state.taskId ? id + ":" + state.taskId : id;
  function draftField(id, label) {
    const field = el("textarea", { id, rows: id === "prompt" ? "6" : "3", maxlength: "4000", placeholder: label, "aria-label": label });
    const key = draftKey(id);
    field.value = state.drafts[key] || "";
    field.addEventListener("input", () => { if (field.value) state.drafts[key] = field.value; else delete state.drafts[key]; saveDrafts(); });
    return field;
  }

  function renderWide() {
    const list = state.hideList ? null : renderTasks()[1];
    let detail = el("div", { class: "detail-pane muted", id: "detail-pane", text: "Choose a task." });
    if (state.view === "task") {
      const task = renderTask();
      const heading = task[0].querySelector("h1");
      detail = el("div", { class: "detail-pane", id: "detail-pane" }, el("h2", { class: "detail-title", text: heading ? heading.textContent : "Task" }), task[1]);
    }
    return [header("Tasks"), el("div", { class: "panes" }, list, detail)];
  }

  function render() {
    if (state.view !== "task" && state.detailLoop) stopDetailLoop();
    if (state.view !== "new" && state.view !== "task" && (state.uploads.length || uploadController || state.uploadNotice)) clearUploads();
    const active = document.activeElement;
    const focused = active && active.id;
    const wide = isWide() && (state.view === "tasks" || state.view === "task");
    app.classList.toggle("wide", wide);
    const view = state.view === "pair" ? renderPair() : wide ? renderWide() : state.view === "task" ? renderTask() : state.view === "new" ? renderNew() : state.view === "artifact" ? renderArtifact() : state.view === "pr" ? renderPullRequest() : state.view === "limits" ? renderLimits() : state.view === "extra" && phone.renderExtra ? phone.renderExtra() : renderTasks();
    if (state.palette && state.device) view.push(renderPalette());
    app.replaceChildren(...view.filter(Boolean));
    if (phone.afterRender) { try { phone.afterRender(); } catch {} }
    const again = focused && document.getElementById(focused);
    if (again && (again.tagName === "TEXTAREA" || again.id === "task-search")) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
  }

  // A reply that could not reach the Mac (no answer at all) waits here and is sent once, with the same
  // clientRequestId, when the connection returns (specs/remote-control.md, "Drafts and offline reply retry").
  const isNetworkError = (error) => !(error instanceof ApiError);
  let flushTimer = null;
  function queueReply(taskId, body) {
    state.pending.push({ taskId, text: body.text, clientRequestId: body.clientRequestId, at: Date.now(), hostId: state.hostId });
    state.pending = state.pending.slice(-20);
    savePending();
    delete state.drafts["reply:" + taskId]; saveDrafts();
    state.notice = "No connection. Your reply is waiting to send.";
    scheduleFlush();
  }
  function scheduleFlush() { if (flushTimer || state.pending.length === 0) return; flushTimer = setTimeout(() => { flushTimer = null; void flushPending(); }, 3000); }
  function dropPending(item, notice) {
    state.pending = state.pending.filter((entry) => entry !== item && entry.clientRequestId !== item.clientRequestId);
    savePending();
    if (notice) state.notice = notice;
  }
  async function flushPending() {
    if (state.flushing || !state.token || state.pending.length === 0) return;
    state.flushing = true;
    try {
      for (const item of [...state.pending]) {
        // A waiting reply belongs to the host it was written on; it sends when that host is targeted again.
        if ((item.hostId || "local") !== state.hostId) continue;
        try {
          const result = await api("tasks/" + encodeURIComponent(item.taskId) + "/actions", { method: "POST", body: { action: "reply", text: item.text, clientRequestId: item.clientRequestId } });
          if (result.outcome === "failed" && /not open on your Mac/u.test(result.message || "")) { dropPending(item, "Your waiting reply was discarded: the task is no longer open on your Mac."); continue; }
          if (result.outcome === "failed") break;
          dropPending(item, result.outcome === "done" ? "Your waiting reply was sent." : (result.message || "Your waiting reply was not sent: the task no longer takes replies."));
        } catch (error) {
          if (isNetworkError(error)) break;
          if (error.status === 404) { dropPending(item, "Your waiting reply was discarded: the task is no longer open on your Mac."); continue; }
          if (error.status === 401) return;
          dropPending(item, error.message || "Your waiting reply could not be sent.");
        }
      }
    } finally { state.flushing = false; }
    render();
    scheduleFlush();
  }

  async function act(body, confirmText) {
    if (body.action === "reply" && !(body.text || "").trim()) return;
    if (body.action === "answer" && !(body.text || "").trim() && !(body.answers && Object.keys(body.answers).length > 0)) return;
    if (confirmText && !window.confirm(confirmText)) return;
    if (body.action === "reply") body = { ...body, clientRequestId: newRequestId() };
    const taskId = state.taskId;
    const key = draftKey(body.action);
    const uploads = state.uploads;
    state.busy = true; state.notice = "Sending…"; render();
    try {
      const result = await api("tasks/" + encodeURIComponent(taskId) + "/actions", { method: "POST", body });
      state.notice = result.outcome === "done" ? "Done" : result.message || (result.outcome === "stale" ? "Already answered." : "Could not do that.");
      if (result.outcome === "done" && (body.action === "reply" || body.action === "answer")) {
        delete state.drafts[key]; saveDrafts();
        if (state.uploads === uploads) { state.uploads = []; state.uploadNotice = ""; state.formAnswers = {}; }
      }
    } catch (error) {
      if (body.action === "reply" && !body.uploads && isNetworkError(error)) queueReply(taskId, body);
      else state.notice = error.message;
    }
    state.busy = false; render();
  }

  const pause = (ms, signal) => new Promise((resolve) => {
    if (signal && signal.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", done);
      resolve();
    }
    if (signal) signal.addEventListener("abort", done, { once: true });
  });

  function maybeNotify(tasks) {
    for (const task of tasks) {
      const waiting = task.status === "approval" || task.status === "question";
      const key = task.taskId + ":" + task.status + ":" + task.since;
      if (!waiting || state.notified.has(key)) continue;
      state.notified.add(key);
      if (state.tasksVersion === null || !("Notification" in window) || Notification.permission !== "granted" || !document.hidden) continue;
      try { new Notification(task.status === "approval" ? "Approval needed" : "Question", { body: task.title, tag: task.taskId }); } catch {}
    }
  }

  async function tasksLoop() {
    const gen = ++state.tasksLoopGen;
    while (state.token && gen === state.tasksLoopGen) {
      try {
        const query = state.tasksVersion === null ? "" : "?after=" + state.tasksVersion;
        const result = await api("tasks" + query);
        if (gen !== state.tasksLoopGen) return;
        maybeNotify(result.tasks);
        state.tasks = result.tasks; state.tasksVersion = result.version;
        if (state.view === "tasks") render();
      } catch (error) { if (error.status === 401) return; await pause(3000); }
    }
  }

  function stopDetailLoop() {
    if (state.detailLoop) { state.detailLoop.abort(); state.detailLoop = null; }
    updateDetail(null);
    clearUploads();
    state.taskId = null;
    state.detailVersion = null;
  }

  async function detailLoop(taskId, controller, graceMisses) {
    // A task that was just started appears on the Mac a moment later: wait for it quietly.
    let misses = 0;
    let accessVersion;
    while (state.token && !controller.signal.aborted) {
      try {
        const query = "?answerQuestions=" + (state.access && state.access.answerQuestions ? "1" : "0")
          + (accessVersion === undefined ? "" : "&answerAccessVersion=" + accessVersion)
          + (state.detailVersion === null ? "" : "&after=" + state.detailVersion);
        const result = await api("tasks/" + encodeURIComponent(taskId) + query, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (typeof result.answerQuestions === "boolean") state.access = { ...state.access, answerQuestions: result.answerQuestions };
        const changed = accessVersion !== undefined && accessVersion !== result.answerAccessVersion;
        accessVersion = result.answerAccessVersion;
        state.detailVersion = result.version;
        if (result.state === "ready") { updateDetail(result.detail, changed); }
        else if (result.state === "unavailable") { updateDetail(null); clearUploads(); state.notice = "This task cannot be read right now."; }
        else if (state.detail) { updateDetail(state.detail, changed); }
        render();
      } catch (error) {
        if (controller.signal.aborted || error.status === 401) return;
        if (error.status === 404 && misses < (graceMisses || 0)) { misses += 1; await pause(1000); continue; }
        state.notice = error.message; render(); await pause(3000);
      }
    }
  }

  function setHash(value) { try { history.replaceState(null, "", location.pathname + value); } catch {} }

  function openTask(taskId, graceMisses) {
    stopDetailLoop();
    setHash("#/tasks/" + encodeURIComponent(taskId));
    state.view = "task"; state.taskId = taskId; state.detail = null; state.detailVersion = null; state.notice = "";
    const controller = new AbortController(); state.detailLoop = controller;
    render(); window.scrollTo(0, 0);
    void detailLoop(taskId, controller, graceMisses);
  }

  function closeTask() { stopDetailLoop(); setHash("#/tasks"); state.view = "tasks"; state.notice = ""; render(); }

  // Stable links: #/tasks/<id> opens that task, #/tasks the list, #/new the New task screen (never sends anything).
  function routeFromHash() {
    const value = location.hash.replace(/^#\/?/u, "");
    if (!state.token || !state.device) return;
    const task = /^tasks\/([^/]{1,512})$/u.exec(value);
    if (task) { let id = ""; try { id = decodeURIComponent(task[1]); } catch { return; } if (id && !(state.view === "task" && state.taskId === id)) openTask(id); return; }
    if (value === "new") { if (state.view !== "new") void openNew(); return; }
    if (value === "limits") { if (state.view !== "limits") openLimits(); return; }
    if (phone.route && phone.route(value)) return;
    if (value === "tasks" && state.view !== "tasks") closeTask();
  }

  async function signOut() {
    if (!window.confirm("Sign out and unpair this device?")) return;
    try { await api("signout", { method: "POST", body: {} }); } catch {}
    forgetDevice("Signed out.");
  }

  // Hardware keyboard and command palette (row 3221): only commands this device's grant allows.
  const hasGrant = (scope) => Array.isArray(state.grantScopes) && state.grantScopes.includes(scope);
  // The workspace commands (row 3218) open the opt-in page on one tab, and only when the page is on
  // for this device and the matching scope (filesystem:read, terminal:read, source-control:write) is.
  function workspaceCommand(id, label, tab, scope) {
    return state.access && state.access.workspace && hasGrant(scope) && phone.pageAvailable && phone.pageAvailable("workspace") && phone.openPage
      ? { id, label, run: () => phone.openPage("workspace", tab) } : null;
  }
  function paletteCommands() {
    const commands = [];
    if (hasGrant("orchestration:operate")) commands.push({ id: "new", label: "New task", run: () => void openNew() });
    if (state.view === "tasks" || state.view === "task") commands.push({ id: "search", label: "Focus search", run: () => { closeTask(); const field = document.getElementById("task-search"); if (field) field.focus(); } });
    if (state.view !== "tasks") commands.push({ id: "back", label: "Back", run: () => closeTask() });
    if (state.taskId) commands.push({ id: "copy", label: "Copy task reference", run: () => void copyTaskReference() });
    for (const command of [
      workspaceCommand("files", "Files", "files", "filesystem:read"),
      workspaceCommand("terminal", "Terminal", "terminal", "terminal:read"),
      workspaceCommand("review", "Review", "review", "source-control:write"),
    ]) if (command) commands.push(command);
    if (isWide()) commands.push({ id: "sidebar", label: "Toggle sidebar", run: () => { state.hideList = !state.hideList; render(); } });
    if (state.tasks.length > 1) { commands.push({ id: "next", label: "Next task", run: () => cycleTask(1) }); commands.push({ id: "prev", label: "Previous task", run: () => cycleTask(-1) }); }
    if (state.hosts.length > 1) { const index = state.hosts.findIndex((host) => host.id === state.hostId); const next = state.hosts[(index + 1) % state.hosts.length]; commands.push({ id: "cycle-host", label: "Cycle host (next: " + next.name + ")", run: () => cycleHost(1) }); }
    return commands;
  }
  async function copyTaskReference() {
    const reference = location.origin + "/#/tasks/" + encodeURIComponent(state.taskId || "");
    try { await navigator.clipboard.writeText(reference); state.notice = "Task reference copied."; } catch { state.notice = reference; }
    render();
  }
  function cycleTask(step) {
    if (state.tasks.length === 0) return;
    const index = state.tasks.findIndex((task) => task.taskId === state.taskId);
    const next = state.tasks[(index + step + state.tasks.length) % state.tasks.length];
    if (next) openTask(next.taskId);
  }
  // Cycle host (row 3221): a real target change. The old host's tasks are cleared, never merged,
  // and every task request from here goes to the new host until the next switch.
  function switchHost(hostId) {
    if (hostId === state.hostId || !state.hosts.some((host) => host.id === hostId)) return;
    stopDetailLoop();
    state.hostId = hostId;
    state.tasks = []; state.tasksVersion = null; state.taskId = null; state.detail = null; state.detailVersion = null;
    state.artifacts = []; state.artifact = null; state.artifactId = null; state.prs = []; state.pr = null; state.prKey = null; state.limits = null; state.startOptions = null;
    state.uploads = []; state.uploadNotice = ""; state.notice = "Host: " + currentHost().name; state.view = "tasks";
    setHash("#/tasks");
    render();
    void tasksLoop();
    if (hostId === "local") { void loadArtifacts(); void loadPullRequests(); void flushPending(); }
  }
  function cycleHost(step) {
    if (state.hosts.length < 2) return;
    const index = state.hosts.findIndex((host) => host.id === state.hostId);
    const next = state.hosts[(index + step + state.hosts.length) % state.hosts.length];
    if (next) switchHost(next.id);
  }
  function openPalette() {
    state.palette = true; render();
    const field = document.getElementById("palette-input");
    if (field) field.focus();
  }
  function closePalette() { state.palette = false; render(); }
  function renderPalette() {
    const commands = paletteCommands();
    const input = el("input", { id: "palette-input", type: "search", placeholder: "Type a command", "aria-label": "Command palette" });
    const list = el("div", { class: "palette-list" }, commands.map((command) => el("button", { type: "button", class: "secondary", "data-command": command.id, text: command.label, onclick: () => { state.palette = false; command.run(); } })));
    input.addEventListener("input", () => {
      const query = input.value.trim().toLowerCase();
      for (const node of list.children) node.hidden = !!query && !node.textContent.toLowerCase().includes(query);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      const first = [...list.children].find((node) => !node.hidden);
      if (first) first.click();
    });
    return el("section", { class: "card palette", id: "palette", "aria-label": "Commands" }, input, list);
  }

  async function startSession() {
    const session = await api("session");
    state.device = session.device; state.host = session.host; state.grantScopes = session.grant && Array.isArray(session.grant.scopes) ? session.grant.scopes : []; state.access = session.access || {}; state.features = session.features || {};
    state.hosts = Array.isArray(session.hosts) ? session.hosts.filter((host) => host && typeof host.id === "string" && typeof host.name === "string").slice(0, 32) : [];
    if (!state.hosts.some((host) => host.id === "local")) state.hosts.unshift({ id: "local", name: (session.host && session.host.name) || "This Mac" });
    state.hostId = "local";
    if (phone.onSession) phone.onSession(); state.view = "tasks"; render();
    void tasksLoop();
    void loadArtifacts();
    void loadPullRequests();
    void browserLoop();
    void loadBrowserTabs();
    void flushPending();
    if (state.shared && hasGrant("orchestration:operate")) { state.drafts.prompt = state.shared; state.shared = ""; saveDrafts(); void openNew(); return; }
    routeFromHash();
  }

  // Started with no connection to the Mac: the paired device is still known here, so the saved pull requests stay readable.
  async function startOffline() {
    const id = readDeviceId();
    if (!state.token || !id) return false;
    state.device = { id, name: "this phone" }; state.view = "tasks";
    await loadPullRequests();
    return state.prs.length > 0;
  }

  const hash = new URLSearchParams(location.hash.slice(1));
  state.fingerprint = (hash.get("fp") || "").replace(/[^0-9A-Fa-f:]/g, "").slice(0, 95);
  // Web Share Target: shared text opens New task prefilled and is never sent (specs/remote-control.md, "Installable page").
  const sharedParams = new URLSearchParams(location.search);
  state.shared = ["title", "text", "url"].map((key) => (sharedParams.get(key) || "").trim()).filter(Boolean).filter((part, index, all) => all.indexOf(part) === index).join("\n").slice(0, 4000);
  if (location.search || hash.has("fp")) history.replaceState(null, "", location.pathname + (hash.has("fp") ? "" : location.hash));
  window.addEventListener("keydown", (event) => {
    if (!state.device) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); state.palette ? closePalette() : openPalette(); return; }
    const target = event.target;
    const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
    if (event.key === "Escape") { if (state.palette) closePalette(); else if (state.view !== "tasks" && state.view !== "pair") closeTask(); return; }
    if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "/") { event.preventDefault(); const field = document.getElementById("task-search"); if (field) field.focus(); }
    else if (event.key === "n" && hasGrant("orchestration:operate")) { event.preventDefault(); void openNew(); }
    else if (event.key === "c" && state.taskId) { event.preventDefault(); void copyTaskReference(); }
    else if (event.key === "[") cycleTask(-1);
    else if (event.key === "]") cycleTask(1);
    else if (event.key === "h" && state.hosts.length > 1) { event.preventDefault(); cycleHost(1); }
    else if (event.key === "H" && state.hosts.length > 1) { event.preventDefault(); cycleHost(-1); }
  });
  window.addEventListener("hashchange", routeFromHash);
  if (wideQuery) wideQuery.addEventListener("change", () => render());
  window.addEventListener("online", () => void flushPending());
  state.token = readToken();
  render();
  // Keeps the page itself, so a restart without a connection can still open it (specs/remote-control.md, "Offline pull requests").
  if (navigator.serviceWorker) navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  if (state.token) startSession().catch(async (error) => {
    if (error.status === 401) return;
    if (!(error instanceof ApiError) && (await startOffline())) return;
    state.view = "pair"; state.device = null; state.notice = error.message; render();
  });
})();
`;
