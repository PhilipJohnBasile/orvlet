// UserTerminalRead on the Host (specs/interactive-terminals.md, "Reading the user's terminal"): the
// bounded output buffer, control sequences removed, the project filter, the last-used default, an
// unknown terminal refused, and the line and size limits.
import assert from "node:assert/strict";
import test from "node:test";
import { orvletUserTerminalReadResponseSchema } from "@orvlet/shared";
import {
  TerminalOutputBuffer,
  tailTerminalLines,
  terminalTextToLines,
} from "../src/terminal/terminalOutputBuffer.js";
import { readUserTerminalOutput } from "../src/terminal/terminalService.js";

test("the buffer keeps only the newest output and says when older output was dropped", () => {
  const buffer = new TerminalOutputBuffer(10);
  buffer.append("12345");
  buffer.append("67890");
  assert.deepEqual(buffer.snapshot(), { text: "1234567890", dropped: false });
  buffer.append("abc");
  assert.deepEqual(buffer.snapshot(), { text: "4567890abc", dropped: true });
});

test("control sequences, carriage returns and backspaces render as the user sees them", () => {
  const raw = "\u001b[1;32m$ \u001b[0mnpm test\r\n\u001b]0;title\u0007progress 10%\rprogress 100%\r\nab\u0008c\r\n";
  assert.deepEqual(terminalTextToLines(raw), ["$ npm test", "progress 100%", "ac", ""]);
  // zsh ends an entered command line with "\r\r\n": the command stays visible.
  assert.deepEqual(terminalTextToLines("work % echo hi\r\r\nhi\r\n"), ["work % echo hi", "hi", ""]);
});

test("a full buffer of backspace spinner output renders in linear time", () => {
  assert.deepEqual(terminalTextToLines("\u0008\u0008ab\u0008\u0008\u0008cd\u0008"), ["c"]);
  // A spinner ("|\b/\b-\b\\\b") with no newline, filling the whole 256 KB buffer.
  const raw = "Working " + "|\u0008/\u0008-\u0008\\\u0008".repeat(32 * 1024) + "done";
  const started = performance.now();
  assert.deepEqual(tailTerminalLines(raw, 200, 20_000).lines, ["Working done"]);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `took ${elapsed.toFixed(0)}ms`);
});

test("the tail honors the line and character limits", () => {
  const raw = Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n") + "\n\n";
  assert.deepEqual(tailTerminalLines(raw, 3, 1000), { lines: ["line 7", "line 8", "line 9"], truncated: true });
  assert.deepEqual(tailTerminalLines("a\nb", 10, 1000), { lines: ["a", "b"], truncated: false });
  assert.deepEqual(tailTerminalLines(raw, 10, 14), { lines: ["line 8", "line 9"], truncated: true });
  assert.equal(tailTerminalLines("a", 10, 100, true).truncated, true);
});

function terminal(cwd: string, output: string, createdAt: number, lastInputAt?: number) {
  const buffer = new TerminalOutputBuffer();
  buffer.append(output);
  return { cwd, createdAt, output: buffer, ...(lastInputAt ? { lastInputAt } : {}) };
}

test("only the project's terminals are read, the last used one by default", () => {
  const terminals = new Map([
    ["0", terminal("/work/app", "old terminal\n", 1_000, 2_000)],
    ["1", terminal("/work/app/sub", "npm ERR! missing script: tset\n", 1_500, 5_000)],
    ["2", terminal("/work/other", "secret elsewhere\n", 1_000, 9_000)],
    ["3", terminal("/work/application", "prefix sibling\n", 1_000, 9_500)],
  ]);
  const result = readUserTerminalOutput(terminals, { workspacePath: "/work/app", maxLines: 50 });
  assert.equal(orvletUserTerminalReadResponseSchema.safeParse(result).success, true);
  assert.ok(result.ok);
  assert.equal(result.terminalId, "1");
  assert.deepEqual(result.lines, ["npm ERR! missing script: tset"]);
  assert.deepEqual(result.terminals.map((entry) => entry.terminalId), ["1", "0"]);

  const chosen = readUserTerminalOutput(terminals, { workspacePath: "/work/app", terminalId: "0", maxLines: 50 });
  assert.ok(chosen.ok);
  assert.deepEqual(chosen.lines, ["old terminal"]);

  const foreign = readUserTerminalOutput(terminals, { workspacePath: "/work/app", terminalId: "2", maxLines: 50 });
  assert.deepEqual(foreign, { ok: false, errorMessage: 'No open terminal "2" belongs to this project.' });

  const none = readUserTerminalOutput(terminals, { workspacePath: "/elsewhere", maxLines: 50 });
  assert.deepEqual(none, { ok: true, terminals: [], lines: [], truncated: false });
});
