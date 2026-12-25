// specs/terminal-search.md: the pure terminal search logic.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/terminalSearch.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  TERMINAL_SEARCH_HIGHLIGHT_LIMIT,
  buildTerminalSearchOptions,
  formatTerminalSearchResultLabel,
  isFocusInTerminal,
  isValidTerminalSearchRegex,
  normalizeDecorationColor,
  noteTerminalSearchKeyAction,
  readTerminalSearchColors,
  registerTerminalSearchTarget,
  resolveTerminalKeyForSearch,
  resolveTerminalSearchFieldKey,
  runFocusedTerminalSearch,
  runTerminalSearchForElement,
} from "../src/terminal/terminalSearch.js";

test("explicit terminal search uses the registered element, rejects retired targets and bypasses menu echo suppression", () => {
  const dom = new JSDOM(
    "<div data-terminal-session><textarea></textarea></div><button>Elsewhere</button>",
  );
  const doc = dom.window.document;
  const session = doc.querySelector("div")!;
  const textarea = doc.querySelector("textarea")!;
  const calls: string[] = [];
  const unregister = registerTerminalSearchTarget(session, {
    isOpen: () => false,
    run: (action) => calls.push(action),
  });
  doc.querySelector("button")!.focus();
  noteTerminalSearchKeyAction("open");
  assert.equal(runTerminalSearchForElement(textarea, "open"), true);
  assert.equal(runTerminalSearchForElement(textarea, "next"), true);
  assert.deepEqual(calls, ["open", "open"]);
  unregister();
  assert.equal(runTerminalSearchForElement(textarea, "open"), false);
  const unregisterAgain = registerTerminalSearchTarget(session, {
    isOpen: () => true,
    run: (action) => calls.push(action),
  });
  session.remove();
  assert.equal(runTerminalSearchForElement(textarea, "previous"), false);
  unregisterAgain();
  assert.equal(runTerminalSearchForElement(null, "open"), false);
  noteTerminalSearchKeyAction("open", 0);
  dom.window.close();
});

const colors = { match: "#fde68a", active: "#facc15" };
const messages = { noResults: "No results", invalidRegex: "Invalid regular expression" };
const key = (init: Partial<KeyboardEvent>) =>
  ({
    key: "",
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    ...init,
  }) as KeyboardEvent;

test("options follow the toggles and carry token colors", () => {
  assert.equal(
    buildTerminalSearchOptions({ query: "", caseSensitive: false, regex: false }, colors, true),
    null,
  );
  const options = buildTerminalSearchOptions(
    { query: "Error", caseSensitive: true, regex: false },
    colors,
    true,
  );
  assert.deepEqual(options, {
    caseSensitive: true,
    regex: false,
    wholeWord: false,
    incremental: true,
    decorations: {
      matchBackground: "#fde68a",
      matchOverviewRuler: "#fde68a",
      activeMatchBackground: "#facc15",
      activeMatchColorOverviewRuler: "#facc15",
    },
  });
  const regex = buildTerminalSearchOptions(
    { query: "err(or)?", caseSensitive: false, regex: true },
    colors,
    false,
  );
  assert.equal(regex?.regex, true);
  assert.equal(regex?.incremental, false);
});

test("an invalid regular expression searches nothing and says so", () => {
  assert.equal(isValidTerminalSearchRegex("a("), false);
  assert.equal(isValidTerminalSearchRegex("a(b)"), true);
  const state = { query: "a(", caseSensitive: false, regex: true };
  assert.equal(buildTerminalSearchOptions(state, colors, true), null);
  assert.equal(
    formatTerminalSearchResultLabel(state, null, messages),
    "Invalid regular expression",
  );
  // The same text without regex mode is a plain search.
  assert.ok(buildTerminalSearchOptions({ ...state, regex: false }, colors, true));
});

test("result labels", () => {
  const state = { query: "x", caseSensitive: false, regex: false };
  assert.equal(formatTerminalSearchResultLabel({ ...state, query: "" }, null, messages), "");
  assert.equal(formatTerminalSearchResultLabel(state, null, messages), "No results");
  assert.equal(
    formatTerminalSearchResultLabel(state, { resultIndex: -1, resultCount: 0 }, messages),
    "No results",
  );
  assert.equal(
    formatTerminalSearchResultLabel(state, { resultIndex: 2, resultCount: 7 }, messages),
    "3 of 7",
  );
  assert.equal(
    formatTerminalSearchResultLabel(
      state,
      { resultIndex: 4, resultCount: TERMINAL_SEARCH_HIGHLIGHT_LIMIT },
      messages,
    ),
    "5 of 1000+",
  );
  assert.equal(
    formatTerminalSearchResultLabel(
      state,
      { resultIndex: -1, resultCount: TERMINAL_SEARCH_HIGHLIGHT_LIMIT },
      messages,
    ),
    "1000+ matches",
  );
});

test("decoration colors accept only hex", () => {
  assert.equal(normalizeDecorationColor(" #ABCDEF ", "#000000"), "#abcdef");
  assert.equal(normalizeDecorationColor("#abc", "#000000"), "#aabbcc");
  assert.equal(normalizeDecorationColor("oklch(0.9 0.1 90)", "#000000"), "#000000");
  assert.deepEqual(
    readTerminalSearchColors((name) => (name === "--color-find-highlight" ? "#713f12" : undefined)),
    { match: "#713f12", active: "#facc15" },
  );
});

test("keys in the find field", () => {
  assert.equal(resolveTerminalSearchFieldKey(key({ key: "Enter" }), true), "next");
  assert.equal(
    resolveTerminalSearchFieldKey(key({ key: "Enter", shiftKey: true }), true),
    "previous",
  );
  assert.equal(resolveTerminalSearchFieldKey(key({ key: "ArrowDown" }), true), "next");
  assert.equal(resolveTerminalSearchFieldKey(key({ key: "ArrowUp" }), true), "previous");
  assert.equal(resolveTerminalSearchFieldKey(key({ key: "Escape" }), true), "close");
  assert.equal(resolveTerminalSearchFieldKey(key({ key: "g", metaKey: true }), true), "next");
  assert.equal(
    resolveTerminalSearchFieldKey(key({ key: "G", metaKey: true, shiftKey: true }), true),
    "previous",
  );
  assert.equal(resolveTerminalSearchFieldKey(key({ key: "g", ctrlKey: true }), false), "next");
  assert.equal(resolveTerminalSearchFieldKey(key({ key: "a" }), true), null);
});

test("keys in the terminal", () => {
  assert.equal(resolveTerminalKeyForSearch(key({ key: "f", metaKey: true }), true, false), "open");
  assert.equal(
    resolveTerminalKeyForSearch(key({ key: "f", ctrlKey: true }), true, false),
    null,
    "⌃F stays the shell's",
  );
  assert.equal(resolveTerminalKeyForSearch(key({ key: "f", ctrlKey: true }), false, false), "open");
  assert.equal(
    resolveTerminalKeyForSearch(key({ key: "g", metaKey: true }), true, false),
    null,
    "⌘G only while open",
  );
  assert.equal(resolveTerminalKeyForSearch(key({ key: "g", metaKey: true }), true, true), "next");
  assert.equal(
    resolveTerminalKeyForSearch(key({ key: "g", metaKey: true, shiftKey: true }), true, true),
    "previous",
  );
  assert.equal(
    resolveTerminalKeyForSearch(key({ key: "f", metaKey: true, altKey: true }), true, false),
    null,
  );
});

test("Find in Task steps aside while focus is in a terminal", () => {
  const dom = new JSDOM(
    '<div data-terminal-session=""><textarea id="xterm"></textarea></div><div contenteditable="true" id="composer"></div>',
  );
  const doc = dom.window.document;
  (doc.getElementById("xterm") as HTMLTextAreaElement).focus();
  assert.equal(isFocusInTerminal(doc), true);
  (doc.getElementById("composer") as HTMLElement).focus();
  assert.equal(isFocusInTerminal(doc), false);
  assert.equal(isFocusInTerminal(undefined), false);
});

test("Edit > Find menu commands reach the focused terminal's find bar", () => {
  const doc = new JSDOM(
    `<!doctype html><body><div data-terminal-session id="t"><textarea id="input"></textarea></div><input id="composer"></body>`,
  ).window.document;
  const runs: string[] = [];
  let open = false;
  const unregister = registerTerminalSearchTarget(doc.getElementById("t")!, {
    isOpen: () => open,
    run: (action) => {
      runs.push(action);
      open = true;
    },
  });
  (doc.getElementById("composer") as HTMLInputElement).focus();
  assert.equal(
    runFocusedTerminalSearch("open", doc, 1_000),
    false,
    "focus outside a terminal: Find in Task",
  );
  (doc.getElementById("input") as HTMLTextAreaElement).focus();
  // Find Next with the bar closed opens it; then Find, Find Next and Find Previous run as asked.
  assert.equal(runFocusedTerminalSearch("next", doc, 2_000), true);
  assert.equal(runFocusedTerminalSearch("open", doc, 3_000), true);
  assert.equal(runFocusedTerminalSearch("next", doc, 4_000), true);
  assert.equal(runFocusedTerminalSearch("previous", doc, 5_000), true);
  assert.deepEqual(runs, ["open", "open", "next", "previous"]);
  // The native menu echo of a key the terminal already handled is not run twice.
  noteTerminalSearchKeyAction("next", 6_000);
  assert.equal(runFocusedTerminalSearch("next", doc, 6_100), true);
  assert.deepEqual(runs, ["open", "open", "next", "previous"]);
  assert.equal(runFocusedTerminalSearch("next", doc, 6_500), true);
  assert.deepEqual(runs, ["open", "open", "next", "previous", "next"]);
  unregister();
  assert.equal(
    runFocusedTerminalSearch("open", doc, 7_000),
    false,
    "an unmounted terminal is not a target",
  );
});
