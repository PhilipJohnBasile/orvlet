// Run from packages/ui with: pnpm exec tsx --test test/nextEditHint.test.ts
// Next-edit locations in the file editor (specs/next-edit-suggestions.md) with real CodeMirror in
// jsdom and the renderer's next-edit store: the hint text, Tab opens the location and advances,
// hiding while typing, Escape clears, a completion takes Tab first, stale answers are dropped.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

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
const rangePrototype = dom.window.Range.prototype as unknown as Record<string, unknown>;
rangePrototype.getClientRects = () => [];
rangePrototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });


const { EditorSelection, EditorState } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const ghost = await import("../src/file-editor/codemirror/ghostText.js");
const { currentEditSuggestion } = await import("../src/file-editor/codemirror/editSuggestions.js");
const { nextEditHint, NEXT_EDIT_HINT_IDLE_MS } = await import("../src/file-editor/codemirror/nextEditHint.js");
const { nextEditLabel, nextEditLabelAt, refreshLocations, useNextEditStore } = await import("../src/file-editor/nextEditStore.js");
const { coreEditorExtensions } = await import("../src/file-editor/codemirror/editorExtensions.js");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const KEY = "/tmp/project";
const API = `${KEY}/src/api.ts`;
const location = (path: string, line: number) => ({ path, absolutePath: `${KEY}/${path}`, line, column: 3, symbol: "fetchUser", preview: "fetchUser()" });

/** An editor of `path` wired like FileEditor wires it; the cursor starts on `cursorLine`. */
function setup(path: string, doc: string, cursorLine: number, opened: Array<[string, number]>) {
  const source = {
    label: (line: number) => nextEditLabelAt(useNextEditStore.getState().entries[KEY], path, line),
    anchorLine: () => {
      const anchor = useNextEditStore.getState().entries[KEY]?.anchor;
      return anchor?.path === path ? anchor.line : null;
    },
    moveAnchor: (line: number) => useNextEditStore.getState().moveAnchor(KEY, path, line),
    go: () => {
      const next = useNextEditStore.getState().take(KEY);
      if (next) opened.push([next.absolutePath, next.line]);
    },
    dismiss: () => useNextEditStore.getState().clear(KEY),
    subscribe: (listener: () => void) => useNextEditStore.subscribe(listener),
    blocked: (state: InstanceType<typeof EditorState>) => {
      const value = ghost.currentGhost(state);
      return Boolean(value.suggestion || value.hint || currentEditSuggestion(state));
    },
  };
  const state = EditorState.create({ doc, extensions: [coreEditorExtensions(), nextEditHint(source), ghost.ghostText({ delayMs: 10_000, request: async () => ({ status: "none" }), cancel: () => undefined })] });
  const view = new EditorView({ parent: document.getElementById("root")!, state });
  view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(cursorLine).from) });
  return view;
}

function key(view: InstanceType<typeof EditorView>, name: string, code: number) {
  const event = new dom.window.KeyboardEvent("keydown", { key: name, keyCode: code, bubbles: true, cancelable: true });
  view.contentDOM.dispatchEvent(event);
  return event;
}

const hintText = (view: InstanceType<typeof EditorView>) => view.dom.querySelector(".cm-next-edit-hint")?.textContent ?? null;
const moveTo = (view: InstanceType<typeof EditorView>, line: number) => view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(line).from) });

test("the hint shows only on the anchor line; Tab there opens the location, elsewhere Tab indents", async () => {
  const opened: Array<[string, number]> = [];
  const view = setup(API, "export function loadUser() {}\n\nexport const x = 1;\n", 1, opened);
  try {
    const store = useNextEditStore.getState();
    store.set(KEY, store.begin(KEY), ["fetchUser"], [location("src/profile.ts", 6), location("src/settings.ts", 3)], { path: API, line: 1 });
    await sleep(0);
    assert.equal(hintText(view), " ⇥ Next edit: profile.ts:6 (1 of 2)");
    moveTo(view, 3);
    assert.equal(hintText(view), null, "not on the anchor line");
    const indent = key(view, "Tab", 9);
    assert.equal(indent.defaultPrevented, true);
    assert.deepEqual(opened, [], "Tab away from the anchor keeps its normal meaning");
    assert.ok(view.state.doc.line(3).text.startsWith(" ") || view.state.doc.line(3).text.startsWith("\t"), "Tab indented");
    moveTo(view, 1);
    await sleep(NEXT_EDIT_HINT_IDLE_MS + 100); // the indentation was an edit: the hint waits for a pause
    key(view, "Tab", 9);
    assert.deepEqual(opened, [[`${KEY}/src/profile.ts`, 6]]);
    await sleep(0);
    assert.deepEqual(useNextEditStore.getState().entries[KEY]!.anchor, { path: `${KEY}/src/profile.ts`, line: 6 }, "the user is navigating: the anchor follows");
    assert.equal(hintText(view), null, "this editor is no longer the anchor");
  } finally {
    view.destroy();
    useNextEditStore.getState().clear(KEY);
  }
});

test("in the opened file the hint waits on the jumped-to line; edits above it move the anchor", async () => {
  const opened: Array<[string, number]> = [];
  const PROFILE = `${KEY}/src/profile.ts`;
  const store = useNextEditStore.getState();
  store.set(KEY, store.begin(KEY), ["fetchUser"], [location("src/profile.ts", 2), location("src/settings.ts", 3)], { path: API, line: 1 });
  useNextEditStore.getState().take(KEY);
  const view = setup(PROFILE, "import x;\nfetchUser();\n", 2, opened);
  try {
    await sleep(0);
    assert.equal(hintText(view), " ⇥ Next edit: settings.ts:3 (2 of 2)");
    view.dispatch({ changes: { from: 0, insert: "// header\n" }, userEvent: "input.type" });
    await sleep(0);
    assert.equal(useNextEditStore.getState().entries[KEY]!.anchor.line, 3, "a line inserted above moved the anchor");
    moveTo(view, 3);
    assert.equal(hintText(view), null, "hidden right after typing");
    await sleep(NEXT_EDIT_HINT_IDLE_MS + 100);
    assert.equal(hintText(view), " ⇥ Next edit: settings.ts:3 (2 of 2)");
    view.dispatch({ effects: ghost.setGhostSuggestion.of({ pos: view.state.selection.main.head, text: "z" }) });
    assert.equal(hintText(view), null, "a completion takes Tab first");
    view.dispatch({ effects: ghost.setGhostSuggestion.of(null) });
    assert.equal(key(view, "Escape", 27).defaultPrevented, true);
    assert.equal(useNextEditStore.getState().entries[KEY], undefined, "Escape cleared the locations");
  } finally {
    view.destroy();
    useNextEditStore.getState().clear(KEY);
  }
});

test("locations follow the file's text: moved lines are found again, fixed ones are dropped", () => {
  const file = `${KEY}/src/profile.ts`;
  const pending = [location("src/profile.ts", 1), location("src/profile.ts", 4), location("src/settings.ts", 2)];
  const moved = refreshLocations(pending, file, "// new first line\nimport { fetchUser } from './api';\n\n\nconst a = fetchUser(1);\n");
  assert.deepEqual(moved.map((item) => `${item.path}:${item.line}:${item.column}`), ["src/profile.ts:2:10", "src/profile.ts:5:11", "src/settings.ts:2:3"]);
  const fixedOne = refreshLocations(pending, file, "import { loadUser } from './api';\n\n\nconst a = fetchUser(1);\n");
  assert.deepEqual(fixedOne.map((item) => `${item.path}:${item.line}`), ["src/profile.ts:4", "src/settings.ts:2"], "one use left: the closer location keeps it");
  const store = useNextEditStore.getState();
  store.set(KEY, store.begin(KEY), ["fetchUser"], pending, { path: API, line: 1 });
  useNextEditStore.getState().refresh(KEY, file, "loadUser();\n");
  useNextEditStore.getState().refresh(KEY, `${KEY}/src/settings.ts`, "loadUser;\n");
  assert.equal(useNextEditStore.getState().entries[KEY], undefined, "every location fixed: the list ends");
});

test("a location reached through an alias survives a refresh of its file (row 1236)", () => {
  const file = `${KEY}/src/use-alias.ts`;
  const text = 'import { getUser } from "./alias.js";\nexport const viaAlias = getUser("3");\n';
  const aliased = (line: number) => ({ ...location("src/use-alias.ts", line), usageName: "getUser", preview: "getUser" });
  const pending = [aliased(1), aliased(2), location("src/ns.ts", 2)];
  const refreshed = refreshLocations(pending, file, text);
  assert.deepEqual(
    refreshed.map((item) => `${item.path}:${item.line}:${item.column}`),
    ["src/use-alias.ts:1:10", "src/use-alias.ts:2:25", "src/ns.ts:2:3"],
    "both alias uses are kept, matched by the alias name",
  );
  assert.equal(refreshed[1]!.preview, 'export const viaAlias = getUser("3");');
  // Opening use-alias.ts after Tab took its first location keeps line 2 pending.
  const store = useNextEditStore.getState();
  store.set(KEY, store.begin(KEY), ["fetchUser"], pending, { path: API, line: 1 });
  assert.equal(useNextEditStore.getState().take(KEY)?.line, 1);
  useNextEditStore.getState().refresh(KEY, file, text);
  const entry = useNextEditStore.getState().entries[KEY]!;
  assert.deepEqual(entry.locations.slice(entry.next).map((item) => `${item.path}:${item.line}`), ["src/use-alias.ts:2", "src/ns.ts:2"]);
  assert.equal(nextEditLabel(entry), "Next edit: use-alias.ts:2 (2 of 3)");
  // Without the alias name the symbol alone no longer matches, and an alias use that is gone is dropped.
  assert.deepEqual(refreshLocations([location("src/use-alias.ts", 2)], file, text), []);
  assert.deepEqual(refreshLocations([aliased(2)], file, "export const viaAlias = 3;\n"), []);
  useNextEditStore.getState().clear(KEY);
});

test("an answer for an older save is dropped, a save without locations keeps the list, closed projects are dropped", () => {
  const store = useNextEditStore.getState();
  const older = store.begin(KEY);
  const newer = useNextEditStore.getState().begin(KEY);
  const anchor = { path: API, line: 1 };
  assert.equal(useNextEditStore.getState().set(KEY, older, ["a"], [location("src/a.ts", 1)], anchor), false);
  assert.equal(useNextEditStore.getState().set(KEY, newer, ["b"], [location("src/b.ts", 2)], anchor), true);
  const empty = useNextEditStore.getState().begin(KEY);
  assert.equal(useNextEditStore.getState().set(KEY, empty, [], [], anchor), false);
  assert.equal(nextEditLabel(useNextEditStore.getState().entries[KEY]), "Next edit: b.ts:2 (1 of 1)");
  useNextEditStore.getState().retain(new Set(["/tmp/other"]));
  assert.equal(useNextEditStore.getState().entries[KEY], undefined, "the project's tab was closed");
});
