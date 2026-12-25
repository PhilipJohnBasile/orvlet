// Run with: pnpm exec tsx --test packages/shared/test/terminal-replay.row2088.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { TERMINAL_REPLAY_RESTART_MARKER, sanitizeTerminalReplay, terminalReplayText } from "../src/index.js";

const E = "\u001b";

test("completed full-screen sessions lose their mode switches but keep the text", () => {
  const out = sanitizeTerminalReplay(`before\n${E}[?1049hVIM${E}[?1049l${E}[?2004h$ after\n`);
  assert.equal(out, "before\nVIM$ after\n");
});

test("a recording that ends inside the alternate screen drops that screen", () => {
  const out = sanitizeTerminalReplay(`$ htop\n${E}[?1049h${E}[?25lCPU 10%`);
  assert.equal(out, "$ htop\n");
});

test("mouse, bracketed paste and cursor-hide are removed; colours and unrelated modes stay", () => {
  assert.equal(sanitizeTerminalReplay(`${E}[?1000;1006h${E}[31mred${E}[0m${E}[?7h`), `${E}[31mred${E}[0m${E}[?7h`);
});

test("replay text ends with a reset and the restart marker; empty stays empty", () => {
  const text = terminalReplayText("hello");
  assert.ok(text.startsWith("hello\r\n"));
  assert.ok(text.includes(TERMINAL_REPLAY_RESTART_MARKER));
  assert.equal(terminalReplayText(`${E}[?1049hscreen`), "");
  assert.equal(terminalReplayText(""), "");
});
