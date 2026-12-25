// Synthetic DOM reuse of the real TerminalSession and real public xterm buffers. No PTY or Electron.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test, mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { handleTerminalScrollbackNavigationKey } from "../src/terminal/terminalScrollbackNavigation.js";
import { ScrollbackBudget } from "../src/terminal/scrollbackBudget.js";
import { sidePaneTerminalSessionRegistry as registry } from "../src/terminal/sidePaneTerminalSessionRegistry.js";

// Node's experimental module mock loader needs explicit names for these CommonJS packages.
Object.assign(globalThis, { self: testDom.window });
const require = createRequire(import.meta.url);
for (const name of ["@xterm/xterm", "@xterm/addon-fit", "@xterm/addon-search", "@xterm/addon-clipboard"]) {
  mock.module(name, { namedExports: require(name) });
}
// The workbench's unrelated service controls are outside this mount-lifetime test.
mock.module("../src/terminal/TerminalWorkbenchLayer.js", { namedExports: { TerminalWorkbenchLayer: () => null } });
const { TerminalSession } = await import("../src/terminal/TerminalSession.js");
const { Terminal } = await import("@xterm/xterm");
const wait = () => new Promise((resolve) => setTimeout(resolve, 100));

test("row 3198: actual TerminalSession unmount/remount rebinds attributes and Jump to latest", async () => {
  const document = testDom.window.document;
  const term = new Terminal({ cols: 2000, rows: 5, scrollback: 5000, allowProposedApi: true });
  const budget = new ScrollbackBudget(term);
  const hostEl = document.createElement("div");
  term.open(hostEl);
  const services = { terminalService: { resize: async () => undefined, getForegroundProcess: async () => ({ busy: false, name: null }) } };
  let disposals = 0;
  registry.register("row3198", { key: "row3198", term, scrollbackBudget: budget, hostEl,
    fitAddon: { fit: () => undefined } as never, terminalId: "synthetic", cwd: "/synthetic", workspaceKey: "remote:synthetic",
    dispose: () => { disposals += 1; budget.dispose(); term.dispose(); } });
  const parent = document.createElement("div"); document.body.appendChild(parent);
  let root = createRoot(parent);
  const render = () => root.render(<OrvletIntlProvider><TerminalSession sessionId="row3198" services={services as never}
    persistentKey="row3198" workspaceKey="remote:synthetic" isVisible={false}
    onShellLabelChange={() => undefined} onOpenBrowserUrl={() => undefined} /></OrvletIntlProvider>);
  try {
    await act(async () => { render(); });
    const oldContainer = parent.querySelector<HTMLElement>("[data-scrollback-limit]")!;
    assert.ok(oldContainer);
    await act(async () => { root.unmount(); }); // clears the old component ref
    assert.equal(disposals, 0);
    root = createRoot(parent);
    await act(async () => { render(); });
    const newContainer = parent.querySelector<HTMLElement>("[data-scrollback-limit]")!;
    assert.ok(newContainer);
    assert.notEqual(newContainer, oldContainer);
    const payload = `${"x".repeat(1999)}\r\n`.repeat(4500);
    await act(async () => { term.write(payload); budget.note(payload); await new Promise<void>((resolve) => term.write("", resolve)); await wait(); });
    assert.ok(Number(newContainer.dataset.scrollbackLimit) < 5000);
    assert.equal(oldContainer.dataset.scrollbackLimit, "5000", "old mount receives no more updates");
    assert.ok(term.buffer.active.baseY > 0, `baseY=${term.buffer.active.baseY}`);
    await act(async () => { term.scrollToTop(); hostEl.querySelector(".xterm-viewport")!.dispatchEvent(new testDom.window.Event("scroll")); await wait(); });
    assert.equal(term.buffer.active.viewportY, 0);
    const button = parent.querySelector<HTMLButtonElement>('[data-testid="terminal-jump-latest"]');
    assert.ok(button, "new mount subscribed to scrolling");
    await act(async () => { button.click(); hostEl.querySelector(".xterm-viewport")!.dispatchEvent(new testDom.window.Event("scroll")); await wait(); });
    assert.equal(parent.querySelector('[data-testid="terminal-jump-latest"]'), null);
    await act(async () => { root.unmount(); });
    registry.release("row3198");
    assert.equal(disposals, 1);
  } finally { await act(async () => { root.unmount(); }); registry.clearForTest(); parent.remove(); }
});

test("row 3198: real xterm alternate-screen Shift+Page keys reach onData through the custom handler", async () => {
  const term = new Terminal({ cols: 80, rows: 5, allowProposedApi: true });
  const host = document.createElement("div"); document.body.appendChild(host); term.open(host);
  const data: string[] = [];
  const subscription = term.onData((value) => data.push(value));
  term.attachCustomKeyEventHandler((event) => !handleTerminalScrollbackNavigationKey(term, event, false));
  try {
    await new Promise<void>((resolve) => term.write("\x1b[?1049h", resolve));
    for (const [key, keyCode] of [["PageUp", 33], ["PageDown", 34]] as const) {
      term.textarea!.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key, keyCode, shiftKey: true, bubbles: true }));
    }
    assert.deepEqual(data, ["\x1b[5;2~", "\x1b[6;2~"]);
    assert.equal(term.buffer.active.type, "alternate");
  } finally { subscription.dispose(); term.dispose(); host.remove(); }
});
