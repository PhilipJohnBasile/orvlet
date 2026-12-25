// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A small chat page served by the local API listener at `GET /chat` (row 2830, specs/orvlet-engine-browser-chat-row2830.md).
/// The page is static and carries no data, so it needs no key to load. It first calls the API without a key and asks for one
/// only when the API answers 401; the key lives in the page's memory only (never in storage, a cookie or the URL). It calls
/// this same listener (same origin, which is allowed only for the engine's own port), so the key check still guards every
/// request, and a page from any other origin still needs the user's trusted-origin list.
enum EngineBrowserChatAPI {
  static let route = "/chat"

  static func matches(_ path: String) -> Bool { path == route || path == route + "/" }

  /// A strict policy: no external loads, no framing, scripts and styles only from this document.
  static let headers = [
    "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
  ]

  /// The engine's own origin on `port`; a page it serves may call it.
  static func isOwnOrigin(_ origin: String, port: UInt16) -> Bool {
    origin == "http://127.0.0.1:\(port)" || origin == "http://localhost:\(port)"
  }

  static let html = """
  <!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Orvlet Engine chat</title>
  <style>
  :root{color-scheme:light dark;font:15px system-ui,sans-serif}body{margin:0;display:flex;flex-direction:column;height:100vh}
  header,form{display:flex;gap:8px;padding:10px;border-bottom:1px solid #8884;align-items:center}form{border:0;border-top:1px solid #8884}
  #log{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px}.m{white-space:pre-wrap;max-width:46rem;padding:8px 10px;border-radius:8px;background:#8881}
  .u{align-self:flex-end;background:#2a6fdb22}input,select,button,textarea{font:inherit;padding:6px 8px}textarea{flex:1;resize:none}#note{color:#a60;padding:0 12px}
  #key{display:none}
  </style></head><body>
  <header><strong>Orvlet Engine</strong><select id="model" aria-label="Model"></select>
  <span id="key"><input id="keyInput" type="password" autocomplete="off" aria-label="API key" placeholder="API key"><button id="keyGo" type="button">Use key</button></span></header>
  <div id="note" role="status"></div><div id="log" aria-live="polite"></div>
  <form id="form"><textarea id="text" rows="2" aria-label="Message" placeholder="Message"></textarea><button id="send">Send</button></form>
  <script>
  let apiKey = "";
  const $ = (id) => document.getElementById(id);
  const headers = () => (apiKey ? { Authorization: "Bearer " + apiKey } : {});
  const note = (text) => { $("note").textContent = text; };
  const history = [];
  function add(role, text) { const d = document.createElement("div"); d.className = "m " + (role === "user" ? "u" : "a"); d.textContent = text; $("log").append(d); $("log").scrollTop = 1e9; return d; }
  async function loadModels() {
    const response = await fetch("/v1/models", { headers: headers() });
    if (response.status === 401) { $("key").style.display = "inline"; note(apiKey ? "That key was refused. Enter the local API key." : "This engine asks for its local API key."); return false; }
    if (!response.ok) { note("The engine answered " + response.status + "."); return false; }
    $("key").style.display = "none"; note("");
    const list = (await response.json()).data || [];
    $("model").replaceChildren(...list.map((m) => Object.assign(document.createElement("option"), { value: m.id, textContent: m.id })));
    return true;
  }
  $("keyGo").onclick = () => { apiKey = $("keyInput").value.trim(); $("keyInput").value = ""; void loadModels(); };
  $("form").onsubmit = async (event) => {
    event.preventDefault();
    const text = $("text").value.trim(); if (!text || !$("model").value) return;
    $("text").value = ""; history.push({ role: "user", content: text }); add("user", text);
    const out = add("assistant", "…");
    try {
      const response = await fetch("/v1/chat/completions", { method: "POST", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify({ model: $("model").value, messages: history, stream: false }) });
      if (response.status === 401) { out.textContent = "The key was missing or refused."; history.pop(); await loadModels(); return; }
      const body = await response.json();
      if (!response.ok) { out.textContent = (body.error && body.error.message) || "The engine refused the request."; history.pop(); return; }
      const answer = body.choices[0].message.content || ""; out.textContent = answer; history.push({ role: "assistant", content: answer });
    } catch (error) { out.textContent = "The engine could not be reached."; history.pop(); }
  };
  void loadModels();
  </script></body></html>
  """
}
