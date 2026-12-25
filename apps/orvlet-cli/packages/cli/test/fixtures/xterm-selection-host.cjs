// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// A real terminal emulator for the raw scrollback receipt (row 1669, specs/tui-v508-terminal-additions.md):
// one Electron window (Chromium) running a full @xterm/xterm Terminal with the DOM renderer and the
// @xterm/addon-clipboard addon, the emulator the desktop app's integrated terminal is built on. A
// Python PTY fixture drives it over stdin/stdout:
//
//   stdin  one JSON object per line: {id, op: "write", b64} | {id, op: "eval", expr} |
//          {id, op: "drag", from: [col, row], to: [col, row]} (viewport cells; real Chromium mouse
//          events through webContents.sendInputEvent, never an OS-level event)
//   stdout "@@R <json>" replies, "@@D <base64>" bytes the emulator sends to the PTY (typed input
//          and answers to terminal queries), "@@READY" once the terminal is open.
//
// The copy path is xterm.js's own: a ClipboardEvent("copy") with a private DataTransfer is
// dispatched on the terminal's textarea, xterm's copy handler fills it with the selection, and the
// system clipboard is never read or written. The clipboard addon's provider only records OSC 52
// writes. Environment: XSEL_COLS, XSEL_ROWS, XSEL_REPO, XSEL_USER_DATA.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { pathToFileURL } = require("node:url");

const cols = Number(process.env.XSEL_COLS || 100);
const rows = Number(process.env.XSEL_ROWS || 50);
const repo = process.env.XSEL_REPO;
const userData = process.env.XSEL_USER_DATA;
app.setPath("userData", userData);
app.commandLine.appendSwitch("use-mock-keychain");
app.commandLine.appendSwitch("disable-features", "MediaSessionService");

const out = (line) => process.stdout.write(`${line}\n`);
const moduleUrl = (relative) => pathToFileURL(path.join(repo, "node_modules", relative)).href;

const page = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="${moduleUrl("@xterm/xterm/css/xterm.css")}">
<style>html,body{margin:0;padding:0;background:#101010}#t{position:absolute;left:0;top:0}</style></head>
<body><div id="t"></div>
<script src="${moduleUrl("@xterm/xterm/lib/xterm.js")}"></script>
<script src="${moduleUrl("@xterm/addon-clipboard/lib/addon-clipboard.js")}"></script>
<script>
const term = new Terminal({ cols: ${cols}, rows: ${rows}, scrollback: 5000, allowProposedApi: true,
  fontFamily: "Menlo, monospace", fontSize: 13, lineHeight: 1 });
const osc52 = [];
term.loadAddon(new ClipboardAddon.ClipboardAddon(undefined, {
  readText: async () => "",
  writeText: async (selection, text) => { osc52.push({ selection, text }); },
}));
term.open(document.getElementById("t"));
const encode = (text) => { const bytes = new TextEncoder().encode(text); let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
term.onData((data) => console.log("@@D " + encode(data)));
term.onBinary((data) => { let s = ""; for (const ch of data) s += ch; console.log("@@D " + btoa(s)); });
const line = (index) => term.buffer.active.getLine(index);
window.fx = {
  write: (b64) => new Promise((resolve) => term.write(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), () => resolve(true))),
  input: (text) => { term.input(text, true); return true; },
  screen: () => {
    const buffer = term.buffer.active; const lines = [];
    for (let i = 0; i < buffer.length; i += 1) { const l = line(i); const t = l ? l.translateToString(true) : "";
      if (l && l.isWrapped && lines.length) lines[lines.length - 1] += t; else lines.push(t); }
    return lines.join("\\n");
  },
  viewport: () => {
    const buffer = term.buffer.active; const result = [];
    for (let r = 0; r < term.rows; r += 1) { const l = line(buffer.viewportY + r);
      result.push({ row: r, text: l ? l.translateToString(true) : "", wrapped: Boolean(l && l.isWrapped) }); }
    return { viewportY: buffer.viewportY, baseY: buffer.baseY, type: buffer.type, rows: result };
  },
  cellRect: (col, row) => {
    const screen = term.element.querySelector(".xterm-screen").getBoundingClientRect();
    const cell = term._core._renderService.dimensions.css.cell;
    return { x: screen.left + col * cell.width, y: screen.top + row * cell.height, w: cell.width, h: cell.height };
  },
  selection: () => ({ has: term.hasSelection(), text: term.getSelection(), position: term.getSelectionPosition() || null }),
  copy: () => {
    term.textarea.focus();
    const data = new DataTransfer();
    const event = new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true });
    term.textarea.dispatchEvent(event);
    return { text: data.getData("text/plain"), types: Array.from(data.types), defaultPrevented: event.defaultPrevented };
  },
  selectAll: () => { term.selectAll(); return term.getSelection(); },
  clearSelection: () => { term.clearSelection(); return true; },
  modes: () => ({ mouseTrackingMode: term.modes.mouseTrackingMode, bracketedPasteMode: term.modes.bracketedPasteMode }),
  osc52: () => osc52.slice(),
  renderer: () => ({ hasDomRows: Boolean(term.element.querySelector(".xterm-rows")), version: "5.5.0-dom" }),
};
console.log("@@READY");
</script></body></html>`;

app.whenReady().then(async () => {
  if (app.dock) app.dock.hide();
  const pagePath = path.join(userData, "xterm-selection.html");
  fs.writeFileSync(pagePath, page);
  const window = new BrowserWindow({
    width: 1200, height: 900, show: false, paintWhenInitiallyHidden: true, focusable: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  const contents = window.webContents;
  contents.on("console-message", (event) => {
    const message = event.message ?? "";
    if (message.startsWith("@@D ")) out(message);
    else if (message === "@@READY") out("@@READY");
  });
  contents.on("render-process-gone", (_event, details) => { out(`@@R ${JSON.stringify({ id: -1, error: `renderer gone: ${details.reason}` })}`); app.exit(3); });
  await window.loadFile(pagePath);

  const drag = async (from, to) => {
    const start = await contents.executeJavaScript(`fx.cellRect(${from[0]}, ${from[1]})`);
    const end = await contents.executeJavaScript(`fx.cellRect(${to[0]}, ${to[1]})`);
    // Cell boundaries: xterm rounds a selection point to the nearest column edge.
    const point = (rect) => ({ x: Math.round(rect.x + 1), y: Math.round(rect.y + rect.h / 2) });
    const a = point(start);
    const b = point(end);
    contents.sendInputEvent({ type: "mouseMove", x: a.x, y: a.y });
    contents.sendInputEvent({ type: "mouseDown", x: a.x, y: a.y, button: "left", clickCount: 1 });
    const steps = 12;
    for (let i = 1; i <= steps; i += 1) {
      const x = Math.round(a.x + ((b.x - a.x) * i) / steps);
      const y = Math.round(a.y + ((b.y - a.y) * i) / steps);
      contents.sendInputEvent({ type: "mouseMove", x, y, button: "left", modifiers: ["leftButtonDown"] });
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    contents.sendInputEvent({ type: "mouseUp", x: b.x, y: b.y, button: "left", clickCount: 1 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { from: a, to: b };
  };

  let chain = Promise.resolve();
  readline.createInterface({ input: process.stdin }).on("line", (raw) => {
    chain = chain.then(async () => {
      let request;
      try {
        request = JSON.parse(raw);
        let result;
        if (request.op === "write") result = await contents.executeJavaScript(`fx.write(${JSON.stringify(request.b64)})`);
        else if (request.op === "eval") result = await contents.executeJavaScript(request.expr);
        else if (request.op === "drag") result = await drag(request.from, request.to);
        else if (request.op === "quit") { out(`@@R ${JSON.stringify({ id: request.id, result: true })}`); app.exit(0); return; }
        else throw new Error(`unknown op ${request.op}`);
        if (request.id !== undefined) out(`@@R ${JSON.stringify({ id: request.id, result })}`);
      } catch (error) {
        out(`@@R ${JSON.stringify({ id: request?.id ?? -1, error: String(error?.stack || error) })}`);
      }
    });
  }).on("close", () => app.exit(0));
});
