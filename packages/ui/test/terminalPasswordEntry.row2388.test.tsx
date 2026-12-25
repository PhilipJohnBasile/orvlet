// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/terminalPasswordEntry.row2388.test.tsx
// Row 2388 (specs/terminal-workbench.md, "Password entry indicator and paste as one line").
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { TerminalPasswordIndicator } from "../src/terminal/TerminalPasswordIndicator.js";
import {
  createPasswordPromptTracker,
  endsWithPasswordPrompt,
  feedTerminalPasswordInput,
  feedTerminalPasswordOutput,
  forgetTerminalPasswordPrompt,
  pasteAsOneLine,
} from "../src/terminal/terminalPasswordPrompt.js";

test("password prompts are recognised, ordinary output is not", () => {
  for (const text of ["Password: ", "[sudo] password for pat: ", "Enter passphrase for key '/Users/pat/.ssh/id_ed25519': ", "pat@host's password: ", "\u001b[1mPassword:\u001b[0m ", "Password (again):"]) {
    assert.equal(endsWithPasswordPrompt(text), true, JSON.stringify(text));
  }
  for (const text of ["", "ls\r\nfile.txt\r\n", "Password: ok\r\n", "the password file is /etc/passwd", "Password:\r\nnext line"]) {
    assert.equal(endsWithPasswordPrompt(text), false, JSON.stringify(text));
  }
});

test("the indicator is on from the prompt until Enter, Ctrl-C or later output", () => {
  const tracker = createPasswordPromptTracker();
  assert.equal(tracker.output("$ sudo ls\r\n[sudo] password for pat: "), true);
  assert.equal(tracker.input("h"), true, "typed characters keep it on");
  assert.equal(tracker.input("\r"), false, "Enter ends it");
  assert.equal(tracker.output("\r\nfile.txt\r\n$ "), false);
  assert.equal(tracker.output("Password: "), true);
  assert.equal(tracker.input("\u0003"), false, "Ctrl-C abandons it");
  assert.equal(tracker.output("Password: "), true);
  assert.equal(tracker.output("\r\nSorry, try again.\r\n"), false, "output on a new line ends it");
});

test("paste as one line strips line breaks without running a command", () => {
  assert.equal(pasteAsOneLine("echo a\necho b\r\necho c\r"), "echo a echo b echo c");
  assert.equal(pasteAsOneLine("  one\n\n\n two  "), "one two");
  assert.equal(pasteAsOneLine("\r\n"), "");
  assert.equal(pasteAsOneLine("single"), "single");
});

test("the pane shows a Password entry indicator only while a program reads a password", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<TerminalPasswordIndicator sessionId="t1" />));
    assert.equal(container.querySelector("[data-terminal-password-entry]"), null);
    await act(async () => feedTerminalPasswordOutput("t1", "[sudo] password for pat: "));
    const badge = container.querySelector("[data-terminal-password-entry]");
    assert.ok(badge, "indicator visible");
    assert.equal(badge.getAttribute("role"), "status");
    assert.match(badge.textContent ?? "", /Password entry/u);
    await act(async () => feedTerminalPasswordOutput("t2", "Password: "));
    await act(async () => feedTerminalPasswordInput("t1", "\r"));
    assert.equal(container.querySelector("[data-terminal-password-entry]"), null, "gone after Enter");
    forgetTerminalPasswordPrompt("t2");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a real PTY running read -s prints a prompt the tracker recognises and Enter ends it", async () => {
  const require = createRequire(import.meta.url);
  const pty = require("node-pty") as typeof import("node-pty");
  const term = pty.spawn("/bin/zsh", ["-f", "-c", 'read -s "?Password: "; echo done'], { name: "xterm-256color", cols: 80, rows: 24, env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color" } });
  const tracker = createPasswordPromptTracker();
  let seen = "";
  let sawPrompt = false;
  term.onData((data) => {
    seen += data;
    if (tracker.output(data)) sawPrompt = true;
  });
  const exited = new Promise<void>((resolve) => term.onExit(() => resolve()));
  for (let i = 0; i < 100 && !sawPrompt; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sawPrompt, true, JSON.stringify(seen));
  term.write("secret\r");
  tracker.input("secret\r");
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
  assert.equal(tracker.active, false);
  assert.equal(seen.includes("secret"), false, "the PTY did not echo the typed password");
  assert.match(seen, /done/u);
});
