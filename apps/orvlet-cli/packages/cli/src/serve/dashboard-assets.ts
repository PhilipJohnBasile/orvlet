// The web dashboard of `orvlet serve` (specs/headless-server.md, "Web dashboard"): static assets
// with no data and no third-party code. The page keeps the pasted token in sessionStorage for the tab
// and renders everything with textContent (model and tool output are untrusted).
export const DASHBOARD_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Orvlet server</title>
<link rel="stylesheet" href="/dashboard.css">
<script src="/dashboard.js" defer></script>
</head>
<body>
<header><h1>Orvlet server</h1><span id="status" role="status"></span></header>
<section id="login">
  <label for="token">Device token</label>
  <input id="token" type="password" autocomplete="off" spellcheck="false" placeholder="orvs1.…">
  <button id="connect" type="button">Connect</button>
  <p class="hint">Print one with <code>orvlet serve devices add --name browser --role start</code>. It is kept only in this tab.</p>
</section>
<main id="app" hidden>
  <section class="panel">
    <h2>New run</h2>
    <div class="row"><label for="agent">Agent</label><select id="agent"></select>
      <label for="mode">Mode</label><select id="mode"><option value="build">Ask before changes</option><option value="edit">Edit automatically</option><option value="plan">Plan</option></select></div>
    <div class="row"><label for="cwd">Folder</label><input id="cwd" placeholder="Default workspace"></div>
    <textarea id="prompt" rows="3" placeholder="What should the agent do?"></textarea>
    <button id="start" type="button">Start</button>
  </section>
  <section class="panel" id="admin">
    <h2>Server</h2>
    <p id="server-info" class="meta"></p>
    <p id="dot-info" class="meta"></p>
    <h3>Sidecars</h3>
    <ul id="sidecars"></ul>
    <p id="sidecars-empty" class="meta" hidden>No sidecars are configured.</p>
    <pre id="sidecar-log" aria-live="polite" hidden></pre>
  </section>
  <section class="panel"><h2>Runs</h2><ul id="runs"></ul></section>
  <section class="panel" id="run" hidden>
    <h2 id="run-title"></h2>
    <div id="approvals"></div>
    <pre id="log" aria-live="polite"></pre>
    <div class="row"><input id="message" placeholder="Send a message"><button id="send" type="button">Send</button>
      <button id="cancel" type="button">Cancel turn</button><button id="grant" type="button">Get grant (admin)</button><button id="close" type="button">Close run</button></div>
  </section>
</main>
</body>
</html>
`;

export const DASHBOARD_CSS = `:root{--bg:#f7f7f5;--fg:#1d1d1f;--muted:#6b6b70;--card:#fff;--border:#dcdcde;--accent:#2b59c3}
@media (prefers-color-scheme:dark){:root{--bg:#161618;--fg:#ececef;--muted:#a0a0a8;--card:#1f1f23;--border:#34343a;--accent:#7aa2ff}}
*{box-sizing:border-box}body{margin:0;padding:16px;background:var(--bg);color:var(--fg);font:14px/1.45 -apple-system,system-ui,sans-serif}
header{display:flex;gap:12px;align-items:baseline}h1{font-size:18px;margin:0 0 12px}h2{font-size:15px;margin:0 0 8px}h3{font-size:13px;margin:8px 0 4px}
.panel,#login{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:12px;margin:0 0 12px;max-width:900px}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 8px}input,select,textarea{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:6px}
input#cwd,input#message,input#token{flex:1;min-width:0;width:100%}textarea{width:100%}button{font:inherit;padding:6px 12px;border-radius:6px;border:1px solid var(--border);background:var(--card);color:inherit;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}ul{list-style:none;margin:0;padding:0}li{padding:6px 0;border-bottom:1px solid var(--border);cursor:pointer}
.hint,#status,.meta{color:var(--muted)}pre{white-space:pre-wrap;word-break:break-word;max-height:50vh;overflow:auto;background:var(--bg);padding:8px;border-radius:6px}
li.sidecar{cursor:default}li.sidecar button{margin:4px 6px 0 0}.approval{border:1px solid var(--accent);border-radius:6px;padding:8px;margin:0 0 8px}`;

export const DASHBOARD_JS = `"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const store = { get(key) { try { return sessionStorage.getItem(key); } catch { return null; } }, set(key, value) { try { sessionStorage.setItem(key, value); } catch {} } };
  let token = store.get("orvlet-token") || "";
  let current = null;
  let stream = null;
  const grants = JSON.parse(store.get("orvlet-grants") || "{}");
  const saveGrant = (runId, grant) => { grants[runId] = grant; store.set("orvlet-grants", JSON.stringify(grants)); };
  const say = (text) => { $("status").textContent = text; };
  async function api(method, path, body, grant) {
    const headers = { authorization: "Bearer " + token };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (grant) headers["x-orvlet-run-grant"] = grant;
    const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error((data.error && data.error.message) || response.statusText);
    return data;
  }
  function item(text, meta, onClick) {
    const li = document.createElement("li");
    li.textContent = text;
    const small = document.createElement("div");
    small.className = "meta";
    small.textContent = meta;
    li.append(small);
    li.addEventListener("click", onClick);
    return li;
  }
  async function refresh() {
    const { runs } = await api("GET", "/v1/runs");
    $("runs").replaceChildren(...runs.map((run) => item(run.agentId + " — " + run.status + " — " + run.id, run.cwd + " · " + run.owner.name, () => open(run.id))));
    if (current) renderApprovals(runs.find((run) => run.id === current));
    await refreshAdmin();
  }
  async function refreshAdmin() {
    const health = await api("GET", "/v1/health").catch(() => null);
    $("server-info").textContent = health ? "Orvlet server " + health.version + " · " + location.host : "";
    const dot = await api("GET", "/v1/dot").catch(() => null);
    const bot = dot && dot.dot;
    $("dot-info").textContent = bot ? "Bot " + bot.name + ": " + (bot.enabled ? (bot.paused ? "paused" : "on") : "off") + " · research " + (bot.research.enabled ? "every " + bot.research.intervalHours + " h" : "off") : "";
    const result = await api("GET", "/v1/sidecars").catch(() => null);
    const sidecars = result ? result.sidecars : [];
    $("sidecars-empty").hidden = sidecars.length > 0;
    $("sidecars").replaceChildren(...sidecars.map((sidecar) => {
      const li = document.createElement("li");
      li.className = "sidecar";
      li.textContent = sidecar.name + " — " + sidecar.status;
      const small = document.createElement("div");
      small.className = "meta";
      small.textContent = (sidecar.pid ? "pid " + sidecar.pid + " · " : "") + "restarts " + sidecar.restarts + " · policy " + sidecar.restartPolicy + (sidecar.lastExit ? " · last exit " + JSON.stringify(sidecar.lastExit) : "");
      const logs = document.createElement("button");
      logs.type = "button";
      logs.textContent = "Logs";
      logs.addEventListener("click", () => act(async () => { const data = await api("GET", "/v1/sidecars/" + encodeURIComponent(sidecar.name) + "/logs"); $("sidecar-log").hidden = false; $("sidecar-log").textContent = sidecar.name + "\\n" + data.lines.join("\\n"); }));
      const restart = document.createElement("button");
      restart.type = "button";
      restart.textContent = "Restart (admin)";
      restart.addEventListener("click", () => act(async () => { await api("POST", "/v1/sidecars/" + encodeURIComponent(sidecar.name) + "/restart"); return "Restarted " + sidecar.name + "."; }));
      li.append(small, logs, restart);
      return li;
    }));
  }
  function renderApprovals(run) {
    const box = $("approvals");
    box.replaceChildren();
    if (!run) return;
    for (const approval of run.pendingApprovals) {
      const div = document.createElement("div");
      div.className = "approval";
      const title = document.createElement("div");
      title.textContent = "Approval: " + approval.title;
      div.append(title);
      for (const option of approval.options) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = option.name;
        button.addEventListener("click", () => act(() => api("POST", "/v1/runs/" + run.id + "/approvals/" + approval.approvalId, { optionId: option.optionId }, grants[run.id])));
        div.append(button);
      }
      box.append(div);
    }
  }
  function line(event) {
    const data = event.data || {};
    if (event.type === "agent_message_chunk" || event.type === "agent_thought_chunk") return data.text || "";
    if (event.type === "user_message") return "\\n> " + data.text + "\\n";
    if (event.type === "tool_call") return "\\n[tool] " + (data.title || data.toolCallId) + "\\n";
    if (event.type === "tool_call_update" && data.status) return "[tool " + data.status + "]\\n";
    if (event.type === "turn_end") return "\\n[turn ended: " + data.stopReason + "]\\n";
    if (event.type === "error") return "\\n[error] " + data.message + "\\n";
    if (event.type === "history_truncated") return "\\n[earlier events were dropped from the log: " + data.missedEvents + " not shown]\\n";
    if (event.type === "message_state" && (data.state === "refused" || data.state === "cancelled" || data.state === "discarded")) return "\\n[message " + data.messageId + " " + data.state + "]\\n";
    if (event.type === "status") return "";
    return "";
  }
  async function open(runId) {
    current = runId;
    $("run").hidden = false;
    $("run-title").textContent = "Run " + runId;
    $("log").textContent = "";
    if (stream) stream.abort();
    const mine = new AbortController();
    stream = mine;
    // A dropped stream resumes after the last sequence number it saw and asks for the pending
    // approvals again (reinit), so nothing is lost and nothing waits unseen.
    let last = 0;
    let ended = false;
    for (let attempt = 0; !mine.signal.aborted && !ended; attempt += 1) {
      const url = "/v1/runs/" + runId + "/events?after=" + last + (attempt > 0 ? "&reinit=1" : "");
      let response;
      try {
        response = await fetch(url, { headers: { authorization: "Bearer " + token, accept: "text/event-stream" }, signal: mine.signal });
      } catch (error) {
        if (mine.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      if (!response.ok || !response.body) return say("Cannot follow this run.");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ done: true }));
        if (done) break;
        buffer += value;
        let index;
        while ((index = buffer.indexOf("\\n\\n")) >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const data = block.split("\\n").filter((row) => row.startsWith("data: ")).map((row) => row.slice(6)).join("\\n");
          if (!data) continue;
          const event = JSON.parse(data);
          if (event.seq > last) last = event.seq;
          if (event.type === "status" && (event.data.status === "closed" || event.data.status === "failed")) ended = true;
          $("log").textContent += line(event);
          if (event.type.startsWith("approval") || event.type === "status" || event.type === "run_state") refresh().catch(() => {});
        }
      }
      if (!ended && !mine.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  async function act(body) { try { const message = await body(); say(typeof message === "string" ? message : ""); await refresh(); } catch (error) { say(error.message); } }
  async function connect() {
    token = $("token").value.trim() || token;
    try {
      const { agents } = await api("GET", "/v1/agents");
      store.set("orvlet-token", token);
      $("agent").replaceChildren(...agents.map((agent) => { const option = document.createElement("option"); option.value = agent.id; option.textContent = agent.name; return option; }));
      $("login").hidden = true;
      $("app").hidden = false;
      await refresh();
      setInterval(() => refresh().catch(() => {}), 5000);
    } catch (error) { say(error.message); }
  }
  $("connect").addEventListener("click", connect);
  $("start").addEventListener("click", () => act(async () => {
    const body = { prompt: $("prompt").value, mode: $("mode").value };
    if ($("cwd").value.trim()) body.cwd = $("cwd").value.trim();
    const result = await api("POST", "/v1/agents/" + encodeURIComponent($("agent").value) + "/run", body);
    saveGrant(result.run.id, result.grant);
    $("prompt").value = "";
    open(result.run.id);
  }));
  $("send").addEventListener("click", () => act(async () => { await api("POST", "/v1/runs/" + current + "/messages", { text: $("message").value }, grants[current]); $("message").value = ""; }));
  $("cancel").addEventListener("click", () => act(() => api("POST", "/v1/runs/" + current + "/cancel", undefined, grants[current])));
  $("grant").addEventListener("click", () => act(async () => { const result = await api("POST", "/v1/runs/" + current + "/grant"); saveGrant(current, result.grant); }));
  $("close").addEventListener("click", () => act(async () => { await api("DELETE", "/v1/runs/" + current, undefined, grants[current]); return "Closed run " + current + "."; }));
  if (token) connect();
})();
`;
