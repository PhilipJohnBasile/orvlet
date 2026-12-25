#!/usr/bin/env node
// Fixture MCP server for MCP Apps (specs/mcp-apps.md). Newline-delimited JSON-RPC over stdio, no
// dependencies. `show_counter` links the ui://fixture/counter app; `increment` is app-only.
import { createInterface } from "node:readline";

let count = 0;
const APP_URI = "ui://fixture/counter";
const APP_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Counter</title>
<style>body{font:14px system-ui;margin:16px}button{font-size:14px;padding:6px 12px}</style></head>
<body>
<h2>Fixture counter</h2>
<p>Count: <strong id="count">?</strong></p>
<p id="status">Waiting for the host…</p>
<button id="inc" type="button">Increment (asks for approval)</button>
<button id="net" type="button">Try network</button>
<p>
<button id="share" type="button">Share selection</button>
<button id="clear" type="button">Clear shared context</button>
<button id="save-state" type="button">Save state</button>
<button id="full" type="button">Full screen</button>
<button id="inline" type="button">Inline</button>
<button id="pip" type="button">Picture in picture</button>
<button id="file" type="button">Save file</button>
</p>
<p id="caps">Capabilities: unknown</p>
<p id="restored">Restored state: none</p>
<script>
// Row 1538: only portable MCP Apps methods, plus Orvlet's instance-state extension when announced.
let nextId = 1;
let hostCapabilities = {};
let clicks = 0;
const STATE_EXTENSION = "orvlet/instance-state";
const pending = new Map();
function request(method, params) {
  const id = nextId++;
  window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
  return new Promise((resolve) => pending.set(id, resolve));
}
function notify(method, params) {
  window.parent.postMessage({ jsonrpc: "2.0", method, params }, "*");
}
function show(result) {
  const value = result && result.structuredContent && result.structuredContent.count;
  if (typeof value === "number") document.getElementById("count").textContent = String(value);
}
window.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || message.jsonrpc !== "2.0") return;
  if (message.id !== undefined && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
    return;
  }
  if (message.method === "ui/notifications/tool-result") show(message.params);
  if (message.method === "ui/notifications/tool-input") {
    document.getElementById("status").textContent = "Input: " + JSON.stringify(message.params.arguments);
  }
});
document.getElementById("inc").addEventListener("click", async () => {
  document.getElementById("status").textContent = "Calling increment…";
  const reply = await request("tools/call", { name: "increment", arguments: { by: 1 } });
  if (reply.error) document.getElementById("status").textContent = "Error: " + reply.error.message;
  else { show(reply.result); document.getElementById("status").textContent = reply.result.isError ? "Tool failed" : "Incremented"; }
});
document.getElementById("net").addEventListener("click", async () => {
  try { await fetch("https://example.com/"); document.getElementById("status").textContent = "network: reachable"; }
  catch (error) { document.getElementById("status").textContent = "network: blocked"; }
});
function report(label, reply) {
  document.getElementById("status").textContent =
    label + ": " + (reply.error ? "error " + reply.error.code + " " + reply.error.message : JSON.stringify(reply.result));
}
document.getElementById("share").addEventListener("click", async () => {
  clicks += 1;
  report("context", await request("ui/update-model-context", {
    content: [{ type: "text", text: "The user selected counter row " + clicks + " in the fixture app." }],
    structuredContent: { selectedRow: clicks },
  }));
});
document.getElementById("clear").addEventListener("click", async () => {
  report("context", await request("ui/update-model-context", { content: [] }));
});
document.getElementById("save-state").addEventListener("click", async () => {
  if (!(hostCapabilities.experimental && hostCapabilities.experimental[STATE_EXTENSION])) {
    document.getElementById("status").textContent = "state: not offered by this host";
    return;
  }
  report("state", await request(STATE_EXTENSION + "/set", { state: { clicks, savedAt: "fixture" } }));
});
document.getElementById("full").addEventListener("click", async () => {
  report("display", await request("ui/request-display-mode", { mode: "fullscreen" }));
});
document.getElementById("inline").addEventListener("click", async () => {
  report("display", await request("ui/request-display-mode", { mode: "inline" }));
});
document.getElementById("pip").addEventListener("click", async () => {
  report("display", await request("ui/request-display-mode", { mode: "pip" }));
});
document.getElementById("file").addEventListener("click", async () => {
  report("file", await request("ui/download-file", {
    contents: [{ type: "resource", resource: { uri: "file:///fixture/counter.txt", mimeType: "text/plain", text: "count=" + document.getElementById("count").textContent + "\\n" } }],
  }));
});
request("ui/initialize", {
  protocolVersion: "2025-06-18",
  appInfo: { name: "fixture-counter", version: "1" },
  appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
}).then(async (reply) => {
  hostCapabilities = (reply.result && reply.result.hostCapabilities) || {};
  document.getElementById("caps").textContent = "Capabilities: " + Object.keys(hostCapabilities).sort().join(", ");
  notify("ui/notifications/initialized", {});
  if (hostCapabilities.experimental && hostCapabilities.experimental[STATE_EXTENSION]) {
    const restored = await request(STATE_EXTENSION + "/get", {});
    const state = restored.result && restored.result.state;
    if (state && typeof state.clicks === "number") clicks = state.clicks;
    document.getElementById("restored").textContent = "Restored state: " + JSON.stringify(state ?? null);
  }
});
</script>
</body></html>`;

const tools = [
  {
    name: "show_counter",
    description: "Show the fixture counter app.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { ui: { resourceUri: APP_URI } },
  },
  {
    name: "increment",
    description: "Increment the fixture counter (app only).",
    inputSchema: { type: "object", properties: { by: { type: "number" } } },
    _meta: { ui: { resourceUri: APP_URI, visibility: ["app"] } },
  },
  // With MCP_APPS_FIXTURE_EXTRA=1: a model-only tool (never callable by an app) and a tool without a UI.
  ...(process.env.MCP_APPS_FIXTURE_EXTRA === "1"
    ? [
        {
          name: "model_only",
          description: "Visible to the model only.",
          inputSchema: { type: "object", properties: {} },
          _meta: { ui: { resourceUri: APP_URI, visibility: ["model"] } },
        },
        { name: "plain", description: "No UI.", inputSchema: { type: "object", properties: {} } },
      ]
    : []),
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

function counterResult() {
  return { content: [{ type: "text", text: `count=${count}` }], structuredContent: { count } };
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      return result(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "mcp-apps-fixture", version: "1.0.0" },
      });
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, { tools });
    case "tools/call":
      if (params?.name === "show_counter") return result(id, counterResult());
      if (params?.name === "increment") {
        count += typeof params.arguments?.by === "number" ? params.arguments.by : 1;
        return result(id, counterResult());
      }
      return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool" } });
    case "resources/list":
      return result(id, { resources: [{ uri: APP_URI, name: "Counter", mimeType: "text/html;profile=mcp-app" }] });
    case "resources/read":
      if (params?.uri !== APP_URI) {
        return send({ jsonrpc: "2.0", id, error: { code: -32002, message: "Resource not found" } });
      }
      return result(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: "text/html;profile=mcp-app",
            text: APP_HTML,
            _meta: {
              ui: {
                prefersBorder: true,
                csp: { connectDomains: ["https://example.com"] },
                // Declared but never granted (row 1538): the pane lists it as not granted.
                permissions: { camera: {} },
              },
            },
          },
        ],
      });
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
});
