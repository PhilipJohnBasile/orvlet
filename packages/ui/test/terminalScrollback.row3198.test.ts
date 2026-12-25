// Row 3198 (specs/composer-chat-ui-rows-3131-3208.md, "Terminal"): the scrollback budget measures
// the UTF-8 text xterm really holds, not PTY characters; the navigation keys scroll a page and jump
// to the oldest/newest output. Both terminal modes use the same helpers (see the wiring test).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ScrollbackBudget,
  TERMINAL_SCROLLBACK_MAX_BYTES,
  TERMINAL_SCROLLBACK_MAX_LINES,
  planScrollbackLimit,
  terminalBufferBytes,
  terminalLineBytes,
} from "../src/terminal/scrollbackBudget.js";
import { handleTerminalScrollbackNavigationKey } from "../src/terminal/terminalScrollbackNavigation.js";

const { Terminal } = (await import("@xterm/xterm")) as typeof import("@xterm/xterm");

// A three-byte UTF-8 code point without a literal non-English string in the source.
const threeByteScalar = () => String.fromCodePoint(0x4e2d);
const fakeLine = (text: string) => ({ translateToString: () => text });
const fakeBuffer = (lines: string[]) => ({
  length: lines.length,
  getLine: (index: number) => (lines[index] === undefined ? undefined : fakeLine(lines[index]!)),
});

const key = (patch: Partial<Parameters<typeof handleTerminalScrollbackNavigationKey>[1]>) => ({
  type: "keydown",
  key: "PageUp",
  shiftKey: true,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...patch,
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

test("row 3198: the budget counts UTF-8 bytes, not JavaScript characters", () => {
  // one, two, three and four-byte scalars: char count would report 4.
  assert.equal(terminalLineBytes(fakeLine(`aé${threeByteScalar()}😀`)), 1 + 2 + 3 + 4 + 1);
  const bytes = terminalBufferBytes(fakeBuffer(["é", "😀"]));
  assert.equal(bytes, (2 + 1) + (4 + 1));
});

test("row 3198: wide UTF-8 lines lower the limit instead of passing 8 MiB", () => {
  const wide = Array.from({ length: TERMINAL_SCROLLBACK_MAX_LINES }, () => 2000);
  const trimmed = planScrollbackLimit({ lineBytes: wide, rows: 24, currentScrollback: 5000 });
  assert.equal(trimmed.fits, true);
  assert.ok(trimmed.scrollback < 5000, String(trimmed.scrollback));
  assert.ok(trimmed.bytes <= TERMINAL_SCROLLBACK_MAX_BYTES, String(trimmed.bytes));
  assert.ok(trimmed.scrollback + 24 >= 1);

  const narrow = Array.from({ length: 4000 }, () => 2000);
  assert.equal(planScrollbackLimit({ lineBytes: narrow, rows: 24, currentScrollback: 5000 }).scrollback, 5000);

  // The 5,000-line cap applies even when the bytes are tiny.
  const many = Array.from({ length: 6000 }, () => 2);
  assert.equal(planScrollbackLimit({ lineBytes: many, rows: 24, currentScrollback: 5000 }).scrollback, 5000);

  // Very wide lines may require fewer than 500 lines; there is no artificial floor.
  const veryWide = Array.from({ length: 200 }, () => 100_000);
  const belowOldFloor = planScrollbackLimit({ lineBytes: veryWide, rows: 24, currentScrollback: 5000 });
  assert.ok(belowOldFloor.scrollback < 500, String(belowOldFloor.scrollback));
  assert.ok(belowOldFloor.bytes <= TERMINAL_SCROLLBACK_MAX_BYTES);

  // A lowered limit is never raised again in the same session.
  assert.equal(planScrollbackLimit({ lineBytes: narrow, rows: 24, currentScrollback: 1000 }).scrollback, 1000);
});

test("row 3198: a viewport that alone passes 8 MiB is reported unresolved, not hidden", () => {
  const rows = 10;
  const screenOnly = Array.from({ length: rows }, () => 2_000_000);
  const plan = planScrollbackLimit({ lineBytes: screenOnly, rows, currentScrollback: 5000 });
  assert.equal(plan.fits, false);
  assert.equal(plan.scrollback, 0);
});

test("row 3198: a real xterm keeps no more than 5,000 scrollback lines", async () => {
  const term = new Terminal({ cols: 80, rows: 5, scrollback: TERMINAL_SCROLLBACK_MAX_LINES, allowProposedApi: true });
  const limits: number[] = [];
  const budget = new ScrollbackBudget(term, (lines) => limits.push(lines));
  try {
    const data = `${"x".repeat(70)}\r\n`.repeat(5200);
    const parsed = new Promise<void>((resolve) => term.write(data, () => resolve()));
    budget.note(data);
    await parsed;
    await settle();
    assert.equal(term.options.scrollback, TERMINAL_SCROLLBACK_MAX_LINES);
    assert.ok(term.buffer.normal.length <= TERMINAL_SCROLLBACK_MAX_LINES + term.rows);
    assert.deepEqual(limits, [], "the 5,000-line limit needs no change");
  } finally {
    budget.dispose();
    term.dispose();
  }
});

test("row 3198: a real xterm trims wide UTF-8 text below 8 MiB through the public buffer", async () => {
  const term = new Terminal({ cols: 2000, rows: 24, scrollback: TERMINAL_SCROLLBACK_MAX_LINES, allowProposedApi: true });
  let lastState: { bytes: number; fits: boolean } | undefined;
  const budget = new ScrollbackBudget(term, (_lines, state) => {
    lastState = state;
  });
  try {
    const line = `${threeByteScalar().repeat(1000)}\r\n`; // 3,000 UTF-8 bytes per line, 9 MB over 3,000 lines
    const data = line.repeat(3000);
    const parsed = new Promise<void>((resolve) => term.write(data, () => resolve()));
    budget.note(data);
    await parsed;
    await settle();
    const bytes = terminalBufferBytes(term.buffer.normal) + terminalBufferBytes(term.buffer.alternate);
    assert.ok(bytes <= TERMINAL_SCROLLBACK_MAX_BYTES, `${bytes} bytes after trim`);
    assert.ok((term.options.scrollback ?? 0) < TERMINAL_SCROLLBACK_MAX_LINES, String(term.options.scrollback));
    assert.equal(lastState?.fits, true);
    assert.ok(lastState!.bytes <= TERMINAL_SCROLLBACK_MAX_BYTES, String(lastState!.bytes));
    assert.match(testDom.window.document.title, /^$/u, "the DOM globals are the test DOM");
  } finally {
    budget.dispose();
    term.dispose();
  }
});

test("row 3198: Shift+PageUp/Down and Ctrl/Cmd+Shift+Home/End scroll; other keys pass through", () => {
  const calls: string[] = [];
  const term = {
    buffer: { active: { type: "normal" as const } },
    input: () => undefined,
    scrollPages: (delta: number) => calls.push(`pages ${delta}`),
    scrollToTop: () => calls.push("top"),
    scrollToBottom: () => calls.push("bottom"),
  };
  assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: "PageUp" }), false), true);
  assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: "PageDown" }), false), true);
  assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: "Home", ctrlKey: true }), false), true);
  assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: "End", metaKey: true }), true), true);
  assert.deepEqual(calls, ["pages -1", "pages 1", "top", "bottom"]);

  calls.length = 0;
  assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: "PageUp", shiftKey: false }), false), false);
  assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: "PageUp", altKey: true }), false), false);
  assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: "Home" }), false), false);
  assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: "PageUp", type: "keyup" }), false), false);
  assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: "PageUp", ctrlKey: true }), false), false);
  assert.deepEqual(calls, []);
});

test("row 3198: both terminal modes wire the same budget and navigation handler", () => {
  const source = readFileSync(new URL("../src/terminal/TerminalSession.tsx", import.meta.url), "utf8");
  assert.equal(source.match(/new ScrollbackBudget\(term\)/gu)?.length, 2);
  assert.equal(source.match(/handleTerminalScrollbackNavigationKey\(term, e, isAppleKeyboardPlatform\(\)\)/gu)?.length, 2);
  assert.equal(source.match(/scrollbackBudget\.note\(data\)/gu)?.length, 2);
  assert.equal(
    source.match(/writeTerminalCreateNotices\(term, created, exitedWhileClosedRef\.current, scrollbackBudget\)/gu)?.length,
    2,
  );
  assert.match(source, /termRef\.current\?\.selectAll\(\)/u);
  assert.match(source, /data-testid="terminal-jump-latest-menu"/u);
  assert.match(source, /data-testid="terminal-jump-latest"/u);
});

const measuredBytes = (term: InstanceType<typeof Terminal>) =>
  terminalBufferBytes(term.buffer.normal) + terminalBufferBytes(term.buffer.alternate);
const assertFits = (term: InstanceType<typeof Terminal>) => {
  assert.ok(measuredBytes(term) <= TERMINAL_SCROLLBACK_MAX_BYTES, `${measuredBytes(term)} retained bytes`);
  assert.ok(term.buffer.normal.length <= term.rows + TERMINAL_SCROLLBACK_MAX_LINES);
};

test("row 3198: 5,000 queued 2 KB writes enforce at end of burst with no later write; later bursts still enforce", async (t) => {
  const term = new Terminal({ cols: 2000, rows: 24, scrollback: 5000, allowProposedApi: true });
  const budget = new ScrollbackBudget(term);
  const chunk = `${"x".repeat(1999)}\r\n`;
  try {
    for (let burst = 0; burst < 2; burst += 1) {
      for (let index = 0; index < 5000; index += 1) { term.write(chunk); budget.note(chunk); }
      let parsedPeakBytes = 0;
      await new Promise<void>((resolve) => term.write("", () => { parsedPeakBytes = measuredBytes(term); resolve(); }));
      await settle();
      assertFits(term);
      t.diagnostic(JSON.stringify({ burst, admittedInputBytes: 5000 * new TextEncoder().encode(chunk).length,
        parsedBeforeEnforcementBytes: parsedPeakBytes, retainedAfterIdleBytes: measuredBytes(term) }));
    }
    term.resize(1000, 48);
    await settle();
    assertFits(term);
    const alternate = `\x1b[?1049h${"a".repeat(1000)}`;
    term.write(alternate); budget.note(alternate);
    await settle();
    assert.equal(term.buffer.active.type, "alternate");
    assertFits(term);
    term.write("\x1b[?1049l"); budget.note("\x1b[?1049l");
    await settle();
    assertFits(term);
  } finally { budget.dispose(); term.dispose(); }
});

test("row 3198: a partial barrier preserves the measurement obligation of later queued input", async () => {
  const term = new Terminal({ cols: 2000, rows: 24, scrollback: 5000, allowProposedApi: true });
  const budget = new ScrollbackBudget(term);
  const chunk = `${"x".repeat(1999)}\r\n`;
  try {
    const first = chunk.repeat(600);
    term.write(first); budget.note(first);
    await Promise.resolve(); // admit the first barrier before the remainder
    for (let i = 0; i < 4500; i += 1) { term.write(chunk); budget.note(chunk); }
    await new Promise<void>((resolve) => term.write("", resolve));
    await settle();
    assertFits(term);
  } finally { budget.dispose(); term.dispose(); }
});

test("row 3198: alternate screens receive pages; composition, nonprimary and mixed modifiers pass through", () => {
  const calls: string[] = [];
  const term = { input: () => calls.push("input"), buffer: { active: { type: "normal" as "normal" | "alternate" } },
    scrollPages: () => calls.push("page"), scrollToTop: () => calls.push("top"), scrollToBottom: () => calls.push("bottom") };
  for (const isApple of [true, false]) {
    assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: "Home", ctrlKey: !isApple, metaKey: isApple }), isApple), true);
    assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: "Home", ctrlKey: isApple, metaKey: !isApple }), isApple), false);
    assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: "Home", ctrlKey: true, metaKey: true }), isApple), false);
    assert.equal(handleTerminalScrollbackNavigationKey(term, key({ isComposing: true }), isApple), false);
    assert.equal(handleTerminalScrollbackNavigationKey(term, key({ keyCode: 229 }), isApple), false);
    for (const k of ["c", "v", "a", "Enter", "ArrowUp"]) {
      assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: k, ctrlKey: true }), isApple), false);
    }
    term.buffer.active.type = "alternate";
    for (const k of ["PageUp", "PageDown", "Home", "End"]) {
      assert.equal(handleTerminalScrollbackNavigationKey(term, key({ key: k, ctrlKey: !isApple, metaKey: isApple }), isApple), k === "PageUp" || k === "PageDown");
    }
    term.buffer.active.type = "normal";
  }
  assert.deepEqual(calls, ["top", "input", "input", "top", "input", "input"]);
});

test("row 3198: disposal makes an admitted parse barrier inert", async () => {
  const term = new Terminal({ cols: 2000, rows: 24, scrollback: 5000, allowProposedApi: true });
  let updates = 0;
  const budget = new ScrollbackBudget(term, () => { updates += 1; });
  const data = `${"x".repeat(1999)}\r\n`.repeat(4500);
  term.write(data); budget.note(data);
  await Promise.resolve();
  budget.dispose();
  await new Promise<void>((resolve) => term.write("", resolve));
  await settle();
  assert.equal(updates, 0);
  assert.equal(term.options.scrollback, 5000);
  term.dispose();
});

test("row 3198: idle measurement catches escape-amplified output below the input quota", async () => {
  const term = new Terminal({ cols: 2000, rows: 24, scrollback: 5000, allowProposedApi: true });
  const budget = new ScrollbackBudget(term);
  try {
    const data = "x\x1b[1998b\r\n".repeat(4500);
    assert.ok(new TextEncoder().encode(data).length < 1024 * 1024);
    term.write(data); budget.note(data);
    await new Promise<void>((resolve) => term.write("", resolve));
    assert.ok(measuredBytes(term) > TERMINAL_SCROLLBACK_MAX_BYTES, "input bytes alone do not bound rendered text");
    await settle();
    assertFits(term);
  } finally { budget.dispose(); term.dispose(); }
});
