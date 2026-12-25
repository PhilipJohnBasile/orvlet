// Run from packages/ui with: pnpm exec tsx --test test/codeEditorExtensions.test.ts
// The file editor's CodeMirror extensions (specs/file-editor.md, "Code editor") with real CodeMirror
// in jsdom: multi-cursor undo grouping, Vim ex commands, git gutters, find and replace, color
// previews and wrap indentation.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import type { GitDiffHunk, GitDiffHunkLine } from "@orvlet/shared";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const globals = [
  "window", "Window", "document", "navigator", "Node", "Text", "HTMLElement", "Element", "MutationObserver", "getSelection",
  "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "KeyboardEvent", "MouseEvent", "Event", "Range", "DOMRect",
];
for (const name of globals) {
  const value = (dom.window as unknown as Record<string, unknown>)[name];
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: typeof value === "function" && /^[a-z]/u.test(name) ? (value as (...args: unknown[]) => unknown).bind(dom.window) : value,
  });
}
// jsdom has no layout; CodeMirror only needs these to exist.
const rangePrototype = dom.window.Range.prototype as unknown as Record<string, unknown>;
rangePrototype.getClientRects = () => [];
rangePrototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });

const { EditorSelection, EditorState } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { history, undo, undoDepth } = await import("@codemirror/commands");
const { search, selectNextOccurrence, selectSelectionMatches, replaceAll, setSearchQuery } = await import("@codemirror/search");
const { tags } = await import("@lezer/highlight");
const { highlightingFor } = await import("@codemirror/language");
const { baseDocumentField, mapBaseLineStart, setBaseDocument } = await import("../src/file-editor/codemirror/baseDocument.js");
const gutters = await import("../src/file-editor/codemirror/gitGutters.js");
const blameHelpers = await import("../src/lib/codeViewerBlame.js");
const { addCursorsAtLineEnds, selectInsideBrackets, orvletEditorKeymap } = await import("../src/file-editor/codemirror/editorCommands.js");
const { buildSearchQuery, countMatches, searchScopeField, setSearchScope } = await import("../src/file-editor/codemirror/searchPanel.js");
const { findColorLiterals, pickerHex, fileHasColorPreviews } = await import("../src/file-editor/codemirror/colorSwatches.js");
const { continuationColumns, leadingIndentColumns } = await import("../src/file-editor/codemirror/softWrap.js");
const { runVimExCommand, registerVimExCommands, setVimEditorHandlers, VIM_UNSAVED_MESSAGE } = await import("../src/file-editor/codemirror/vimMode.js");
const { spansToDecorations } = await import("../src/file-editor/codemirror/treeSitterHighlighting.js");
const { orvletHighlightStyle } = await import("../src/file-editor/codemirror/theme.js");
const { syntaxHighlighting } = await import("@codemirror/language");
const { CAPTURE_NAMES } = await import("../src/file-editor/codemirror/treeSitterLanguages.js");
const { minimalChange } = await import("../src/file-editor/CodeEditorView.js");
const { normalizeFileEditorSettings, DEFAULT_FILE_EDITOR_SETTINGS } = await import("../src/lib/fileEditorSettings.js");

type Transaction = import("@codemirror/state").Transaction;
type State = import("@codemirror/state").EditorState;

function run(state: State, command: (target: { state: State; dispatch: (transaction: Transaction) => void }) => boolean): State {
  let next = state;
  assert.ok(command({ state, dispatch: (transaction) => (next = transaction.state) }));
  return next;
}

function view(doc: string, extensions: import("@codemirror/state").Extension = []) {
  return new EditorView({ parent: document.getElementById("root")!, state: EditorState.create({ doc, extensions: [history(), extensions] }) });
}

test("select next occurrence, then typing at every cursor, is one undo step", () => {
  let state = EditorState.create({
    doc: "foo bar foo baz foo",
    selection: EditorSelection.range(0, 3),
    extensions: [history(), EditorState.allowMultipleSelections.of(true), search()],
  });
  state = run(state, selectNextOccurrence);
  state = run(state, selectNextOccurrence);
  assert.equal(state.selection.ranges.length, 3);
  state = state.update(state.replaceSelection("qux"), { userEvent: "input.type" }).state;
  assert.equal(state.doc.toString(), "qux bar qux baz qux");
  assert.equal(undoDepth(state), 1);
  state = run(state, undo);
  assert.equal(state.doc.toString(), "foo bar foo baz foo");
});

test("select all occurrences and a column selection each edit as one undo step", () => {
  let state = EditorState.create({
    doc: "let a = 1;\nlet b = a;\nreturn a;",
    selection: EditorSelection.single(4, 5),
    extensions: [history(), EditorState.allowMultipleSelections.of(true), search()],
  });
  state = run(state, selectSelectionMatches);
  assert.equal(state.selection.ranges.length, 3);
  state = state.update(state.replaceSelection("value"), { userEvent: "input.type" }).state;
  assert.equal(state.doc.toString(), "let value = 1;\nlet b = value;\nreturn value;");
  state = run(state, undo);
  assert.equal(state.doc.toString(), "let a = 1;\nlet b = a;\nreturn a;");

  // A rectangular (column) selection is one range per line; typing replaces every row at once.
  let column = EditorState.create({
    doc: "abc\ndef\nghi",
    selection: EditorSelection.create([EditorSelection.range(1, 2), EditorSelection.range(5, 6), EditorSelection.range(9, 10)]),
    extensions: [history(), EditorState.allowMultipleSelections.of(true)],
  });
  column = column.update(column.replaceSelection("_"), { userEvent: "input.type" }).state;
  assert.equal(column.doc.toString(), "a_c\nd_f\ng_i");
  column = run(column, undo);
  assert.equal(column.doc.toString(), "abc\ndef\nghi");
});

test("cursors at line ends and select inside brackets", () => {
  let state = EditorState.create({
    doc: "one\ntwo\nthree\n",
    selection: EditorSelection.range(1, 9),
    extensions: [EditorState.allowMultipleSelections.of(true)],
  });
  state = run(state, addCursorsAtLineEnds);
  assert.deepEqual(state.selection.ranges.map((range) => range.head), [3, 7, 13]);

  let brackets = EditorState.create({ doc: "call(a, [b, c], d)", selection: EditorSelection.cursor(10) });
  brackets = run(brackets, selectInsideBrackets);
  assert.equal(brackets.sliceDoc(brackets.selection.main.from, brackets.selection.main.to), "b, c");
  brackets = run(brackets, selectInsideBrackets);
  assert.equal(brackets.sliceDoc(brackets.selection.main.from, brackets.selection.main.to), "a, [b, c], d");

  const keys = orvletEditorKeymap.map((binding) => binding.mac ?? binding.key);
  for (const key of ["Ctrl-Cmd-e", "Ctrl-g", "Mod-Alt-/", "Mod-Alt-f", "Mod-e", "Shift-Alt-i", "Ctrl-Cmd-m", "Ctrl-\\", "Ctrl-|"]) {
    assert.ok(keys.includes(key), `${key} is bound`);
  }
  // Keys the app handles at window level are not claimed by the editor.
  for (const key of ["Ctrl-m", "Mod-/", "Mod-Shift-l", "Mod-[", "Mod-]"]) assert.ok(!keys.includes(key), `${key} is left to the app`);
});

test("Vim ex commands save, refuse to quit while dirty, discard with !, and save before closing", async () => {
  const calls: string[] = [];
  let dirty = true;
  let saveSucceeds = true;
  const handlers = {
    save: async () => {
      calls.push("save");
      if (saveSucceeds) dirty = false;
      return saveSucceeds;
    },
    isDirty: () => dirty,
    close: () => calls.push("close"),
    discard: () => {
      calls.push("discard");
      dirty = false;
    },
    notify: (message: string) => calls.push(`notify:${message}`),
  };
  await runVimExCommand(handlers, "quit");
  assert.deepEqual(calls, [`notify:${VIM_UNSAVED_MESSAGE}`]);
  calls.length = 0;
  await runVimExCommand(handlers, "write");
  assert.deepEqual(calls, ["save"]);
  calls.length = 0;
  await runVimExCommand(handlers, "quit");
  assert.deepEqual(calls, ["close"]);
  calls.length = 0;
  dirty = true;
  saveSucceeds = false;
  await runVimExCommand(handlers, "wq");
  assert.deepEqual(calls, ["save"], "a failed save does not close");
  calls.length = 0;
  await runVimExCommand(handlers, "quit", true);
  assert.deepEqual(calls, ["discard", "close"]);

  // The real Vim extension routes `:w`, `:q`, `:q!` and `:wq` typed in its command line to these handlers.
  const { vim, Vim, getCM } = await import("@replit/codemirror-vim");
  registerVimExCommands(Vim as never);
  const editor = view("hello", [vim()]);
  const routed: string[] = [];
  let routedDirty = true;
  setVimEditorHandlers(editor, {
    save: async () => {
      routed.push("save");
      routedDirty = false;
      return true;
    },
    isDirty: () => routedDirty,
    close: () => routed.push("close"),
    discard: () => routed.push("discard"),
    notify: () => routed.push("notify"),
  });
  const cm = getCM(editor)!;
  Vim.handleEx(cm as never, "q");
  Vim.handleEx(cm as never, "w");
  await new Promise((resolve) => setTimeout(resolve, 0));
  Vim.handleEx(cm as never, "q!");
  Vim.handleEx(cm as never, "wq");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(routed, ["notify", "save", "discard", "close", "save", "close"]);
  editor.destroy();
});

const hunk = (oldStart: number, oldLines: number, newStart: number, newLines: number, lines: Array<[GitDiffHunkLine["kind"], string]>): GitDiffHunk => ({
  oldStart,
  oldLines,
  newStart,
  newLines,
  section: "",
  fingerprint: "f",
  lines: lines.map(([kind, text]) => ({ kind, text, noNewlineAtEnd: false })),
});

test("hunks become added, modified and deleted line marks; staged hunks map through unstaged ones", () => {
  const unstaged = [
    hunk(1, 4, 1, 5, [["context", "a"], ["remove", "b"], ["add", "B"], ["add", "B2"], ["context", "c"], ["remove", "d"], ["context", "e"]]),
  ];
  assert.deepEqual(gutters.uncommittedLineMarks(unstaged, []), [
    { line: 2, kind: "modified" },
    { line: 3, kind: "added" },
    { line: 5, kind: "deleted" },
  ]);
  // Index line 10 is below the unstaged hunk, which added one line net: working-tree line 11.
  assert.equal(gutters.mapIndexLineToWorkingTree(10, unstaged), 11);
  // Index line 2 ("b") was removed again in the working tree.
  assert.equal(gutters.mapIndexLineToWorkingTree(2, unstaged), null);
  // Index line 3 ("c") is context: working-tree line 4.
  assert.equal(gutters.mapIndexLineToWorkingTree(3, unstaged), 4);
  const staged = [hunk(9, 0, 10, 1, [["add", "new"]])];
  assert.deepEqual(gutters.uncommittedLineMarks(unstaged, staged).at(-1), { line: 11, kind: "added" });
  // A pure deletion without context is reported at the line before it and marks the line after.
  assert.deepEqual(gutters.uncommittedLineMarks([hunk(3, 2, 2, 0, [["remove", "x"], ["remove", "y"]])], []), [{ line: 3, kind: "deleted" }]);
});

test("git and blame markers are placed on the base document and move with edits", () => {
  let state = EditorState.create({
    doc: "one\ntwo\nthree\nfour",
    extensions: [baseDocumentField, gutters.gitChangeField, gutters.blameStateField],
  });
  // Edits made before the Host's hunks arrive: two lines inserted at the top.
  state = state.update({ changes: { from: 0, insert: "x\ny\n" } }).state;
  state = state.update({ effects: gutters.setGitLineMarks.of([{ line: 3, kind: "modified" }]) }).state;
  assert.deepEqual(gutters.gitChangePositions(state), [state.doc.line(5).from]);
  state = state.update({ changes: { from: 0, insert: "z\n" } }).state;
  assert.deepEqual(gutters.gitChangePositions(state), [state.doc.line(6).from]);
  assert.equal(mapBaseLineStart(state, 1), state.doc.line(4).from);
  state = state.update({
    effects: gutters.addBlameLines.of({
      lines: [{ line: 2, commit: "a".repeat(40), author: "Ada", authorTime: 0, summary: "init", isUncommitted: false }],
      labels: { notCommitted: "Not committed" },
    }),
  }).state;
  const blame = gutters.blameMarkers(state).iter();
  assert.equal(blame.from, state.doc.line(5).from);
  // After a save, the saved text is the new base.
  state = state.update({ effects: setBaseDocument.of(state.doc) }).state;
  assert.equal(mapBaseLineStart(state, 1), 0);
});

test("blame heatmap: markers are tinted by age and the tooltip shows the author's velocity", () => {
  const { blameAgeLevel, summarizeBlameAuthors } = blameHelpers;
  const now = Date.parse("2026-09-29T00:00:00Z") / 1000;
  const day = 86_400;
  const line = (n: number, author: string, commit: string, daysAgo: number, isUncommitted = false) => ({
    line: n, commit: commit.repeat(40).slice(0, 40), author, authorTime: now - daysAgo * day, summary: `change ${n}`, isUncommitted,
  });
  const lines = [
    line(1, "Ada", "a", 400), line(2, "Ada", "b", 100), line(3, "Ada", "b", 100),
    line(4, "Grace", "c", 20), line(5, "Grace", "d", 2), line(6, "", "0", 0, true),
  ];
  assert.deepEqual(lines.map((entry) => blameAgeLevel(entry, now)), [1, 2, 2, 3, 4, 4]);
  assert.equal(blameAgeLevel(line(7, "Old", "e", 3000), now), 0);
  const [ada, grace] = summarizeBlameAuthors(lines);
  assert.deepEqual({ author: ada!.author, lines: ada!.lines, commits: ada!.commits }, { author: "Ada", lines: 3, commits: 2 });
  // Two commits 300 days apart: about 0.05 a week, rounded to one decimal.
  assert.equal(ada!.commitsPerWeek, 0);
  // Two commits 18 days apart: 2 / (18 / 7).
  assert.equal(grace!.commitsPerWeek, 0.8);

  const root = document.getElementById("root")!;
  const view = new EditorView({
    parent: root,
    state: EditorState.create({ doc: "1\n2\n3\n4\n5\n6", extensions: [baseDocumentField, gutters.blameStateField] }),
  });
  try {
    view.dispatch({ effects: gutters.addBlameLines.of({ lines, labels: { notCommitted: "Not committed" }, nowSeconds: now }) });
    const markers: Array<{ age: string; title: string; tint: string }> = [];
    for (let iterator = gutters.blameMarkers(view.state).iter(); iterator.value; iterator.next()) {
      const element = iterator.value.toDOM!(view) as HTMLElement;
      markers.push({ age: element.dataset.blameAge ?? "", title: element.title, tint: element.style.backgroundColor });
    }
    assert.deepEqual(markers.map((marker) => marker.age), ["1", "2", "2", "3", "4", "4"]);
    assert.match(markers[4]!.title, /Grace: 2 of 6 loaded lines, 2 commits, 0.8 a week since 2026-09-/u);
    assert.match(markers[0]!.title, /^aaaaaaaaaa · Ada · 2025-08-25 · change 1\nAda: 3 of 6 loaded lines, 2 commits/u);
    assert.equal(markers[5]!.title, "Not committed", "uncommitted lines are nobody's");
    assert.notEqual(markers[4]!.tint, markers[0]!.tint, "newer lines are tinted more strongly");
  } finally {
    view.destroy();
  }
});

test("find: regular expression, whole word and in-selection; replace all is one undo step", () => {
  const doc = "cat catalog cat\nconcat cat";
  const state = EditorState.create({ doc, extensions: [searchScopeField] });
  const options = { search: "cat", replace: "", caseSensitive: false, regexp: false, wholeWord: false, inSelection: false };
  assert.equal(countMatches(state, buildSearchQuery(options)).count, 5);
  assert.equal(countMatches(state, buildSearchQuery({ ...options, wholeWord: true })).count, 3);
  assert.equal(countMatches(state, buildSearchQuery({ ...options, search: "^c\\w+", regexp: true })).count, 2);
  assert.equal(buildSearchQuery({ ...options, search: "(", regexp: true }).valid, false);
  const scoped = state.update({ effects: setSearchScope.of([{ from: 16, to: doc.length }]) }).state;
  assert.equal(countMatches(scoped, buildSearchQuery({ ...options, inSelection: true })).count, 2);

  const editor = view(doc, [searchScopeField, search()]);
  editor.dispatch({ effects: setSearchScope.of([{ from: 0, to: 15 }]) });
  editor.dispatch({ effects: setSearchQuery.of(buildSearchQuery({ ...options, replace: "dog", wholeWord: true, inSelection: true })) });
  assert.ok(replaceAll(editor));
  assert.equal(editor.state.doc.toString(), "dog catalog dog\nconcat cat");
  assert.ok(undo(editor));
  assert.equal(editor.state.doc.toString(), doc);
  editor.destroy();
});

test("color literals, picker values and wrap indentation", () => {
  const css = "a { color: #fff; background: rgb(0 0 0 / 50%); border-color: #11223344; }\n&#123; x#abc";
  assert.deepEqual(findColorLiterals(css).map((literal) => literal.text), ["#fff", "rgb(0 0 0 / 50%)", "#11223344"]);
  assert.equal(pickerHex("#fff"), "#ffffff");
  assert.equal(pickerHex("#A1B2C3"), "#a1b2c3");
  assert.equal(pickerHex("#11223344"), null);
  assert.ok(fileHasColorPreviews("site.css") && fileHasColorPreviews("App.tsx") && !fileHasColorPreviews("notes.md"));
  assert.equal(leadingIndentColumns("\t  x", 4), 6);
  assert.equal(continuationColumns("    return value", 4, true, 2), 6);
  assert.equal(continuationColumns("    return value", 4, false, 2), 2);
});

test("worker spans become marks with the palette's classes; the draft sync uses minimal changes", () => {
  const state = EditorState.create({ doc: "const x = 1;", extensions: [syntaxHighlighting(orvletHighlightStyle)] });
  const keyword = CAPTURE_NAMES.indexOf("keyword");
  const number = CAPTURE_NAMES.indexOf("number");
  const decorations = spansToDecorations(state, new Uint32Array([0, 5, keyword, 10, 11, number, 99, 100, 9999]));
  const classes: Array<[number, number, string]> = [];
  decorations.between(0, state.doc.length, (from, to, value) => {
    classes.push([from, to, (value.spec as { class: string }).class]);
  });
  assert.deepEqual(classes, [
    [0, 5, highlightingFor(state, [tags.keyword])!],
    [10, 11, highlightingFor(state, [tags.number])!],
  ]);
  assert.deepEqual(minimalChange("hello world", "hello brave world"), { from: 6, to: 6, insert: "brave " });
  assert.equal(minimalChange("same", "same"), null);
  assert.deepEqual(normalizeFileEditorSettings({ vimMode: true, hangingIndent: 3, softWrap: "yes" }), {
    ...DEFAULT_FILE_EDITOR_SETTINGS,
    vimMode: true,
  });
});

test("the Tree-sitter client posts open/edit, applies only current results and feeds folds", async () => {
  const { treeSitterHighlighting } = await import("../src/file-editor/codemirror/treeSitterHighlighting.js");
  const { foldable } = await import("@codemirror/language");
  const posted: Array<Record<string, unknown>> = [];
  let listener: ((event: MessageEvent) => void) | null = null;
  const worker = {
    postMessage: (message: Record<string, unknown>) => posted.push(message),
    addEventListener: (type: string, handler: (event: MessageEvent) => void) => {
      if (type === "message") listener = handler;
    },
    terminate: () => posted.push({ type: "terminated" }),
  };
  const unavailable: string[] = [];
  const doc = "function f() {\n  return 1;\n}\n";
  const editor = view(doc, [
    syntaxHighlighting(orvletHighlightStyle),
    treeSitterHighlighting({ languageId: "javascript", createWorker: () => worker as never, onUnavailable: (message) => unavailable.push(message), debounceMs: 1 }),
  ]);
  const open = posted.find((message) => message.type === "open")!;
  assert.equal(open.text, doc);
  const docId = open.docId as string;
  const reply = (data: unknown) => listener!({ data } as MessageEvent);
  // A result for another version is ignored; the current one is applied.
  reply({ type: "folds", docId, version: 7, ranges: new Uint32Array([14, 26]) });
  assert.equal(foldable(editor.state, 0, 14), null);
  reply({ type: "folds", docId, version: 0, ranges: new Uint32Array([14, 26]) });
  assert.deepEqual(foldable(editor.state, 0, 14), { from: 14, to: 26 });
  reply({ type: "highlights", docId, version: 0, from: 0, to: doc.length, spans: new Uint32Array([0, 8, CAPTURE_NAMES.indexOf("keyword")]) });
  assert.ok(editor.contentDOM.querySelectorAll("span[class]").length > 0);
  // An edit is sent as the changes against the version the worker has.
  editor.dispatch({ changes: { from: 0, insert: "// x\n" } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const edit = posted.find((message) => message.type === "edit")!;
  assert.deepEqual(
    { version: edit.version, baseVersion: edit.baseVersion, changes: edit.changes, length: edit.length },
    { version: 1, baseVersion: 0, changes: [[0, 0, "// x\n"]], length: doc.length + 5 },
  );
  // Folds move with the edit until the worker answers.
  assert.deepEqual(foldable(editor.state, 5, 19), { from: 19, to: 31 });
  reply({ type: "resync", docId });
  assert.equal(posted.filter((message) => message.type === "open").length, 2);
  reply({ type: "failed", docId, message: "grammar missing" });
  assert.deepEqual(unavailable, ["grammar missing"]);
  editor.destroy();
  assert.ok(posted.some((message) => message.type === "close") && posted.some((message) => message.type === "terminated"));
});
