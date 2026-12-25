// The guest page of the LAN design share (row 2897). Kept apart from the listener so the server
// stays small and the page can be inspected on its own.
type DesignShareAccess = "view" | "comment" | "edit";

/** The parts of the room the guest page needs; kept structural so the page does not import the server. */
interface DesignSharePerson {
  name: string;
  access: DesignShareAccess;
  token: string;
}

interface DesignShareRoom {
  designName: string;
  scripted: boolean;
  readonly currentSha256: string;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
  :root { color-scheme: light dark; --bg:#faf8f4; --surface:#fff; --ink:#1c1a17; --muted:#6b655d; --line:#ddd6ca; --accent:#8a4b2a; }
  @media (prefers-color-scheme: dark) { :root { --bg:#151311; --surface:#1d1a17; --ink:#f2ece3; --muted:#a49c91; --line:#38322b; --accent:#ffb454; } }
  * { box-sizing: border-box; }
  html, body { margin:0; height:100%; background:var(--bg); color:var(--ink); font: 14px/1.45 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  .bar { display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:8px 12px; border-bottom:1px solid var(--line); background:var(--surface); }
  .bar b { font-weight:600; }
  .pill { border:1px solid var(--line); border-radius:999px; padding:3px 9px; font-size:12px; color:var(--muted); }
  .bar button, .bar input, .bar textarea, .panel button, .panel input { font:inherit; color:var(--ink); background:var(--bg); border:1px solid var(--line); border-radius:7px; padding:5px 8px; }
  .bar button { cursor:pointer; }
  .layout { display:grid; grid-template-columns: minmax(0,1fr) 340px; height: calc(100% - 46px); }
  @media (max-width: 800px) { .layout { grid-template-columns: 1fr; height:auto; } iframe { height: 60vh; } }
  iframe { border:0; width:100%; height:100%; background:#fff; }
  .panel { border-left:1px solid var(--line); overflow:auto; padding:10px 12px; background:var(--surface); }
  .panel h2 { font-size:12px; letter-spacing:.08em; text-transform:uppercase; color:var(--muted); margin:14px 0 6px; }
  .msg { border-bottom:1px solid var(--line); padding:6px 0; }
  .msg .who { font-size:12px; color:var(--muted); }
  .msg .who b { color:var(--ink); font-weight:600; }
  .composer { display:flex; gap:6px; margin-top:6px; }
  .composer input { flex:1; min-width:0; }
  .hint { color:var(--muted); font-size:12px; }
  .empty { color:var(--muted); font-style:italic; }
  #edit { display:none; width:100%; height: 45vh; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; }
</style></head>
<body>
  <div class="bar">
    <b>__TITLE__</b>
    <span class="pill" id="who"></span>
    <span class="pill" id="access"></span>
    <span style="flex:1"></span>
    <span class="hint" id="status">Connecting…</span>
  </div>
  <div class="layout">
    <iframe id="design" title="Shared design" sandbox="__SANDBOX__"></iframe>
    <div class="panel">
      <div id="tools"></div>
      <h2>Comments</h2>
      <div id="comments"></div>
      <div class="composer"><input id="comment" placeholder="Comment on the selected element…"><button id="send-comment">Comment</button></div>
      <h2>Chat with the agent</h2>
      <div id="chat"></div>
      <div class="composer"><input id="chat-text" placeholder="Ask the agent for a change…"><button id="send-chat">Send</button></div>
      <p class="hint" id="chat-note">The owner's app forwards your message to the agent in the same task thread; replies appear here.</p>
      <span id="edit-area"></span>
    </div>
  </div>
<script>
const CFG = __CONFIG__;
const BASE = (location.pathname.endsWith("/") ? location.pathname.slice(0, -1) : location.pathname) + "/";
const $ = (id) => document.getElementById(id);
let selected = "";
const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
$("who").textContent = CFG.name;
$("access").textContent = CFG.access;
$("design").src = BASE + "raw?t=" + encodeURIComponent(CFG.token);
const canComment = CFG.access === "comment" || CFG.access === "edit";
const canEdit = CFG.access === "edit";
if (!canComment) { $("comment").disabled = true; $("send-comment").disabled = true; $("comment").placeholder = "View-only link"; }
if (!canComment) { $("chat-text").disabled = true; $("send-chat").disabled = true; $("chat-note").textContent = "View-only links cannot chat with the agent."; }
if (canEdit) {
  $("tools").innerHTML = '<button id="edit-toggle">Edit the design source</button> <span class="hint">Save writes the same file in the project.</span><br><textarea id="edit" aria-label="Design source"></textarea> <button id="save" style="display:none">Save design</button>';
  $("edit-toggle").onclick = async () => {
    const area = $("edit");
    if (area.style.display === "block") { area.style.display = "none"; $("save").style.display = "none"; return; }
    const response = await fetch(BASE + "raw?t=" + encodeURIComponent(CFG.token));
    area.value = await response.text();
    area.style.display = "block"; $("save").style.display = "inline-block";
  };
  $("save").onclick = async () => {
    const response = await fetch(BASE + "edit", { method: "POST", headers: { "content-type": "application/json", "x-design-token": CFG.token }, body: JSON.stringify({ html: $("edit").value, expectedSha256: CFG.sha }) });
    const body = await response.json().catch(() => ({}));
    $("status").textContent = response.ok ? "Saved. The owner's canvas shows the new revision." : (body.message || "The save was refused.");
    if (response.ok) setTimeout(() => location.reload(), 600);
  };
}
const post = async (path, body) => {
  const response = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json", "x-design-token": CFG.token }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  $("status").textContent = response.ok ? "Sent." : (data.message || "The server refused that.");
  return response.ok;
};
$("send-comment").onclick = async () => { const text = $("comment").value.trim(); if (!text) return; if (await post("comment", { text, element: selected })) { $("comment").value = ""; refresh(); } };
$("send-chat").onclick = async () => { const text = $("chat-text").value.trim(); if (!text) return; if (await post("chat", { text })) { $("chat-text").value = ""; refresh(); } };
if (CFG.pickable) {
  $("design").addEventListener("load", () => {
    try {
      const doc = $("design").contentDocument;
      doc.addEventListener("pointerover", (event) => { const el = event.target.closest("[id]"); if (el) el.style.outline = "2px solid #8a4b2a"; }, true);
      doc.addEventListener("pointerout", (event) => { const el = event.target.closest("[id]"); if (el) el.style.outline = ""; }, true);
      doc.addEventListener("click", (event) => { if (!canComment) return; const el = event.target.closest("[id]"); if (!el) return; event.preventDefault(); selected = "#" + el.id; $("status").textContent = "Selected " + selected; }, true);
    } catch (error) { /* A scripted design cannot be picked; that is fine. */ }
  });
}
const render = (state) => {
  if (CFG.sha !== state.designSha256) { CFG.sha = state.designSha256; $("design").src = BASE + "raw?t=" + encodeURIComponent(CFG.token) + "&v=" + state.designSha256; }
  CFG.sha = state.designSha256;
  $("comments").innerHTML = state.comments.filter((m) => m.kind === "comment").map((m) => '<div class="msg"><div class="who"><b>' + esc(m.author) + '</b> · ' + esc(m.access) + (m.element ? ' · ' + esc(m.element) : '') + '</div>' + esc(m.text) + '</div>').join("") || '<p class="empty">No comments yet.</p>';
  $("chat").innerHTML = state.chat.map((m) => '<div class="msg"><div class="who"><b>' + esc(m.author) + '</b></div>' + esc(m.text) + '</div>').join("") || '<p class="empty">No messages yet.</p>';
  $("status").textContent = "Live · " + state.people.length + " people";
};
const refresh = async () => {
  try {
    const response = await fetch(BASE + "state?t=" + encodeURIComponent(CFG.token));
    if (!response.ok) { $("status").textContent = "This link is no longer active."; return; }
    render(await response.json());
  } catch { $("status").textContent = "Waiting for the app…"; }
};
refresh();
setInterval(refresh, 2000);
</script>
</body></html>`;

export function pageFor(room: DesignShareRoom, person: DesignSharePerson): string {
  const pickable = !room.scripted;
  const config = JSON.stringify({ name: person.name, access: person.access, token: person.token, sha: room.currentSha256, pickable }).replace(/</gu, "\\u003c");
  return PAGE.replace(/__TITLE__/gu, escapeHtml(room.designName))
    .replace("__SANDBOX__", pickable ? "allow-same-origin" : "allow-scripts")
    .replace("__CONFIG__", config);
}

