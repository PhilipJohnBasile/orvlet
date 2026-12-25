// Run with: TSX_TSCONFIG_PATH=packages/ui/tsconfig.json node --experimental-test-module-mocks --import tsx --test packages/ui/test/editorReliabilityErgonomics.test.tsx
// Covers editor reliability, save/base-document safety, blame refresh after save, Find & Replace,
// Go to Line/Column, Symbol Outline (LSP + Tree-sitter + Markdown), Show Whitespace, Diagnostics
// summary, EditorStatusBar, SymbolOutlineBar, EditorDiffPanel, and Trust banner dismissibility.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://localhost",
  pretendToBeVisual: true,
});
const GLOBALS = [
  "window",
  "Window",
  "document",
  "navigator",
  "Node",
  "Text",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLButtonElement",
  "Element",
  "MutationObserver",
  "getSelection",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "getComputedStyle",
  "KeyboardEvent",
  "MouseEvent",
  "Event",
  "Range",
  "DOMRect",
  "customElements",
] as const;
for (const name of GLOBALS) {
  const value = (dom.window as unknown as Record<string, unknown>)[name];
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value:
      typeof value === "function" && /^[a-z]/u.test(name)
        ? (value as (...args: unknown[]) => unknown).bind(dom.window)
        : value,
  });
}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  configurable: true,
  writable: true,
  value: true,
});
const rangePrototype = dom.window.Range.prototype as unknown as Record<string, unknown>;
rangePrototype.getClientRects = () => [];
rangePrototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });

const { createRoot } = await import("react-dom/client");
const { EditorSelection, EditorState, Text } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { setDiagnostics } = await import("@codemirror/lint");
const { getSearchQuery } = await import("@codemirror/search");
const {
  getFileEditorDraftKey,
  isDraftDirty,
  useFileEditorDraftStore,
} = await import("../src/lib/fileEditor.js");
const {
  DEFAULT_FILE_EDITOR_SETTINGS,
  normalizeFileEditorSettings,
} = await import("../src/lib/fileEditorSettings.js");
const { autoSaveAttemptKey } = await import("../src/file-editor/editorSaveMode.js");
const {
  baseDocumentField,
  mapBaseLineStart,
  setBaseDocument,
} = await import("../src/file-editor/codemirror/baseDocument.js");
const { blameGutter } = await import("../src/file-editor/codemirror/gitGutters.js");
const {
  orvletGoToLine,
  openGoToLine,
  parseEditorGoToTarget,
} = await import("../src/file-editor/codemirror/gotoLinePanel.js");
const {
  openFindAndReplace,
  openFindPanel,
  orvletSearch,
  useSelectionForFind,
} = await import("../src/file-editor/codemirror/searchPanel.js");
const {
  filterOutlineSymbols,
  languageDisplayNameForFile,
  normalizeLspDocumentSymbols,
  parseMarkdownHeadingSymbols,
} = await import("../src/file-editor/codemirror/symbolOutline.js");
const {
  parseTreeSitterRequest,
  parseTreeSitterResponse,
} = await import("../src/file-editor/codemirror/treeSitterProtocol.js");
const { whitespaceExtension } = await import("../src/file-editor/codemirror/editorExtensions.js");
const { summarizeDiagnostics } = await import("../src/file-editor/codemirror/lsp/diagnostics.js");
const { computeCursorInfo } = await import("../src/file-editor/CodeEditorView.js");
const { EditorStatusBar } = await import("../src/file-editor/EditorStatusBar.js");
const { SymbolOutlineBar } = await import("../src/file-editor/SymbolOutlineBar.js");
const { countPatchHunks, summarizePatchChanges } = await import("../src/file-editor/EditorDiffPanel.js");
const { LanguageServerTrustBanner } = await import("../src/file-editor/LanguageServerStatusChip.js");
const { attachLanguageServer } = await import("../src/file-editor/codemirror/lsp/languageServerClients.js");

const VERSION_A = { sha256: "a".repeat(64), size: 10, mtimeMs: 1 };
const VERSION_B = { sha256: "b".repeat(64), size: 12, mtimeMs: 2 };

test("draft store tracks EOL changes as dirty, reverts both text and EOL, and updates baseLineEnding on save", () => {
  const key = getFileEditorDraftKey({ workspacePath: "/proj", workspaceIdentity: "remote-1", path: "/proj/a.ts" });
  const store = useFileEditorDraftStore.getState();
  store.load(key, "one\ntwo\n", VERSION_A, true);
  assert.equal(isDraftDirty(useFileEditorDraftStore.getState().drafts[key]), false);

  store.setLineEnding(key, "crlf");
  const afterEol = useFileEditorDraftStore.getState().drafts[key]!;
  assert.equal(afterEol.lineEnding, "crlf");
  assert.equal(afterEol.baseLineEnding, "lf");
  assert.equal(isDraftDirty(afterEol), true);
  assert.notEqual(
    autoSaveAttemptKey({ text: afterEol.text, lineEnding: "lf", version: VERSION_A }),
    autoSaveAttemptKey(afterEol),
  );

  store.revert(key);
  const reverted = useFileEditorDraftStore.getState().drafts[key]!;
  assert.equal(reverted.lineEnding, "lf");
  assert.equal(isDraftDirty(reverted), false);

  store.setLineEnding(key, "crlf");
  store.markSaved(key, "one\ntwo\n", VERSION_B, "crlf");
  const saved = useFileEditorDraftStore.getState().drafts[key]!;
  assert.equal(saved.baseLineEnding, "crlf");
  assert.equal(isDraftDirty(saved), false);
  store.discard(key);
});

test("setBaseDocument preserves unsaved edits typed while an async save was in flight", () => {
  const state0 = EditorState.create({
    doc: "line1\nline2\nline3\n",
    extensions: [baseDocumentField],
  });
  // User typed "extra\n" at the top, saved ("extra\nline1\nline2\nline3\n"), and BEFORE save finished
  // typed "draft\n" at the top too.
  const stateWithDraft = state0.update({ changes: { from: 0, insert: "draft\nextra\n" } }).state;
  const savedBase = Text.of(["extra", "line1", "line2", "line3", ""]);
  const afterSave = stateWithDraft.update({
    effects: setBaseDocument.of({ base: savedBase, current: stateWithDraft.doc }),
  }).state;
  // Saved base line 1 ("extra") now lives on line 2 of the live buffer (after "draft\n").
  assert.equal(mapBaseLineStart(afterSave, 1), afterSave.doc.line(2).from);
  assert.equal(mapBaseLineStart(afterSave, 2), afterSave.doc.line(3).from);
});

test("blame gutter re-requests blame immediately after a save updates baseDocumentField", async () => {
  const calls: Array<{ startLine: number; endLine: number }> = [];
  const root = document.getElementById("root")!;
  const view = new EditorView({
    parent: root,
    state: EditorState.create({
      doc: "one\ntwo\nthree\n",
      extensions: [
        baseDocumentField,
        blameGutter({
          labels: { notCommitted: "Not committed" },
          load: async (range) => {
            calls.push(range);
            return {
              status: "ok",
              lines: [
                { line: 1, commit: "a".repeat(40), author: "Ada", authorTime: 1, summary: "init", isUncommitted: false },
                { line: 2, commit: "a".repeat(40), author: "Ada", authorTime: 1, summary: "init", isUncommitted: false },
                { line: 3, commit: "a".repeat(40), author: "Ada", authorTime: 1, summary: "init", isUncommitted: false },
                { line: 4, commit: "a".repeat(40), author: "Ada", authorTime: 1, summary: "init", isUncommitted: false },
              ],
            };
          },
          onUnavailable: () => undefined,
        }),
      ],
    }),
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const initialCalls = calls.length;
    assert.ok(initialCalls >= 1);
    // Simulate save updating the base document without docChanged or viewportChanged.
    view.dispatch({ effects: setBaseDocument.of(Text.of(["one", "two", "three", ""])) });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(calls.length > initialCalls, "blame must reload after save replaces the base document");
  } finally {
    view.destroy();
  }
});

test("Go to Line / Column parses absolute, colon, and relative targets and moves the cursor", () => {
  assert.deepEqual(parseEditorGoToTarget("12", 50, 1), { line: 12, column: 1 });
  assert.deepEqual(parseEditorGoToTarget("12:7", 50, 1), { line: 12, column: 7 });
  assert.deepEqual(parseEditorGoToTarget(":3:4", 50, 1), { line: 3, column: 4 });
  assert.deepEqual(parseEditorGoToTarget("+5", 50, 10), { line: 15, column: 1 });
  assert.deepEqual(parseEditorGoToTarget("-20", 50, 10), { line: 1, column: 1 });
  assert.deepEqual(parseEditorGoToTarget("+100", 50, 10), { line: 50, column: 1 });
  assert.equal(parseEditorGoToTarget("0", 50, 1), null);
  assert.equal(parseEditorGoToTarget("51", 50, 1), null);
  assert.equal(parseEditorGoToTarget("abc", 50, 1), null);

  const view = new EditorView({
    parent: document.getElementById("root")!,
    state: EditorState.create({ doc: "first\nsecond line\nthird line\n", extensions: [orvletGoToLine()] }),
  });
  try {
    assert.equal(openGoToLine(view), true);
    const panel = view.dom.querySelector<HTMLFormElement>("[data-testid=file-editor-goto-line]");
    assert.ok(panel, "go to line panel renders");
    const input = panel.querySelector<HTMLInputElement>("[data-testid=file-editor-goto-line-input]")!;
    input.value = "2:8";
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    panel.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    const cursor = computeCursorInfo(view.state);
    assert.deepEqual({ line: cursor.line, column: cursor.column }, { line: 2, column: 8 });
    assert.equal(view.dom.querySelector("[data-testid=file-editor-goto-line]"), null);
  } finally {
    view.destroy();
  }
});

test("Find & Replace keeps replace collapsed on Find, expands on Find+Replace, and syncs external queries (Cmd+E)", () => {
  const view = new EditorView({
    parent: document.getElementById("root")!,
    state: EditorState.create({
      doc: "Alpha alpha beta",
      selection: EditorSelection.range(0, 5),
      extensions: [orvletSearch()],
    }),
  });
  try {
    openFindPanel(view);
    const replaceInput = view.dom.querySelector<HTMLInputElement>("[data-testid=file-editor-replace-input]")!;
    const replaceRow = replaceInput.closest<HTMLElement>(".cm-orvlet-replace-row")!;
    assert.equal(replaceRow.hidden, true, "Replace row starts collapsed on Cmd+F");

    // External Cmd+E sets search query to "Alpha"; clicking Match Case must keep "Alpha" (not stale empty options).
    useSelectionForFind(view);
    assert.equal(getSearchQuery(view.state).search, "Alpha");
    const caseToggle = view.dom.querySelector<HTMLButtonElement>("[data-toggle=caseSensitive]")!;
    caseToggle.click();
    assert.equal(getSearchQuery(view.state).search, "Alpha");
    assert.equal(getSearchQuery(view.state).caseSensitive, true);

    // openFindAndReplace expands Replace row.
    openFindAndReplace(view);
    assert.equal(replaceRow.hidden, false, "Replace row expands on Alt+Cmd+F");

    // Empty selection disables "In selection" toggle when off.
    view.dispatch({ selection: EditorSelection.cursor(0) });
    const selToggle = view.dom.querySelector<HTMLButtonElement>("[data-toggle=inSelection]")!;
    assert.equal(selToggle.disabled, true);
  } finally {
    view.destroy();
  }
});

test("Symbol outline normalizes LSP DocumentSymbol + SymbolInformation, Markdown headings, and filters by rank", () => {
  const lspHierarchical = normalizeLspDocumentSymbols([
    {
      name: "AuthService",
      kind: 5,
      range: { start: { line: 0, character: 0 }, end: { line: 20, character: 1 } },
      selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 17 } },
      children: [
        {
          name: "login",
          kind: 6,
          range: { start: { line: 4, character: 2 }, end: { line: 10, character: 3 } },
          selectionRange: { start: { line: 4, character: 2 }, end: { line: 4, character: 7 } },
        },
      ],
    },
  ]);
  assert.deepEqual(lspHierarchical, [
    { kind: "class", name: "AuthService", line: 1, column: 7 },
    { kind: "method", name: "login", container: "AuthService", line: 5, column: 3 },
  ]);

  const lspFlat = normalizeLspDocumentSymbols([
    {
      name: "helper",
      kind: 12,
      containerName: "utils",
      location: { uri: "file:///a.ts", range: { start: { line: 9, character: 0 }, end: { line: 9, character: 6 } } },
    },
  ]);
  assert.deepEqual(lspFlat, [{ kind: "function", name: "helper", container: "utils", line: 10, column: 1 }]);

  const md = [
    "# Overview",
    "```md",
    "# Not a heading inside code fence",
    "```",
    "## Setup",
    "### Local",
    "## Usage",
  ].join("\n");
  assert.deepEqual(parseMarkdownHeadingSymbols(md), [
    { kind: "h1", name: "Overview", line: 1, column: 1 },
    { kind: "h2", name: "Setup", container: "Overview", line: 5, column: 1 },
    { kind: "h3", name: "Local", container: "Overview › Setup", line: 6, column: 1 },
    { kind: "h2", name: "Usage", container: "Overview", line: 7, column: 1 },
  ]);

  const ranked = filterOutlineSymbols(
    [
      { kind: "function", name: "computeValue", line: 1, column: 1 },
      { kind: "function", name: "val", line: 2, column: 1 },
      { kind: "function", name: "validateInput", line: 3, column: 1 },
    ],
    "val",
  );
  assert.deepEqual(
    ranked.map((item) => item.name),
    ["val", "validateInput", "computeValue"],
  );

  assert.equal(languageDisplayNameForFile("app.tsx"), "TSX");
  assert.equal(languageDisplayNameForFile("Makefile"), "Makefile");
  assert.equal(languageDisplayNameForFile("README"), "Plain text");
});

test("Tree-sitter symbols protocol validates requests and responses", () => {
  assert.deepEqual(
    parseTreeSitterRequest({ type: "symbols", docId: "outline-1", languageId: "typescript", text: "function a() {}" }),
    { type: "symbols", docId: "outline-1", languageId: "typescript", text: "function a() {}" },
  );
  assert.equal(parseTreeSitterRequest({ type: "symbols", docId: "", languageId: "typescript", text: "" }), null);
  assert.deepEqual(
    parseTreeSitterResponse({
      type: "symbols",
      docId: "outline-1",
      symbols: [{ kind: "function", name: "a", line: 1, column: 1 }],
    }),
    {
      type: "symbols",
      docId: "outline-1",
      symbols: [{ kind: "function", name: "a", line: 1, column: 1 }],
    },
  );
  assert.equal(
    parseTreeSitterResponse({
      type: "symbols",
      docId: "outline-1",
      symbols: [{ kind: "function", name: "a", line: 0, column: 1 }],
    }),
    null,
    "0-based invalid line is rejected",
  );
});

test("cursor info, diagnostics summary, showWhitespace setting, and patch hunk counting", () => {
  const multi = EditorState.create({
    doc: "alpha\nbeta\ngamma",
    selection: EditorSelection.create([EditorSelection.range(0, 5), EditorSelection.range(6, 10)]),
    extensions: [EditorState.allowMultipleSelections.of(true), whitespaceExtension(true)],
  });
  assert.deepEqual(computeCursorInfo(multi), {
    line: 1,
    column: 6,
    selectedChars: 9,
    selectedLines: 2,
    cursorCount: 2,
  });

  const diagView = new EditorView({
    parent: document.getElementById("root")!,
    state: EditorState.create({ doc: "const x = 1;" }),
  });
  try {
    diagView.dispatch(
      setDiagnostics(diagView.state, [
        { from: 0, to: 5, severity: "error", message: "err" },
        { from: 6, to: 7, severity: "warning", message: "warn" },
        { from: 10, to: 11, severity: "info", message: "info" },
      ]),
    );
    assert.deepEqual(summarizeDiagnostics(diagView.state), {
      errors: 1,
      warnings: 1,
      info: 1,
      hints: 0,
      total: 3,
    });
  } finally {
    diagView.destroy();
  }

  assert.equal(DEFAULT_FILE_EDITOR_SETTINGS.showWhitespace, false);
  assert.equal(normalizeFileEditorSettings({ showWhitespace: true }).showWhitespace, true);
  assert.equal(normalizeFileEditorSettings({ showWhitespace: "bad" }).showWhitespace, false);
  const samplePatch = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n+b\n@@ -10,1 +10,2 @@\n+c\n";
  assert.equal(countPatchHunks(samplePatch), 2);
  assert.deepEqual(summarizePatchChanges(samplePatch), { hunks: 2, additions: 2, deletions: 1 });
});

test("EditorStatusBar, SymbolOutlineBar, and LanguageServerTrustBanner render interactive controls cleanly", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const events: string[] = [];
  try {
    await act(async () =>
      root.render(
        createElement("div", null, [
          createElement(LanguageServerTrustBanner, {
            key: "trust",
            status: {
              kind: "untrusted",
              text: "typescript-language-server runs code from this project. Trust this folder to start language servers.",
            },
            onTrustFolder: () => events.push("trust"),
            onDismiss: () => events.push("dismiss"),
          }),
          createElement(SymbolOutlineBar, {
            key: "outline",
            open: true,
            fileName: "index.ts",
            loadSymbols: async () => ({
              source: "tree-sitter",
              symbols: [
                { kind: "function", name: "alpha", line: 3, column: 1 },
                { kind: "function", name: "beta", line: 12, column: 1 },
              ],
            }),
            onSelect: (sym) => events.push(`jump:${sym.name}:${sym.line}`),
            onClose: () => events.push("close-outline"),
          }),
          createElement(EditorStatusBar, {
            key: "status",
            cursor: { line: 4, column: 9, selectedChars: 0, selectedLines: 0, cursorCount: 1 },
            diagnostics: { errors: 2, warnings: 1, info: 0, hints: 0, total: 3 },
            lspConnected: true,
            lineEnding: "lf",
            indentStyle: "auto",
            indentUnit: "  ",
            softWrap: false,
            showWhitespace: false,
            languageLabel: "TypeScript",
            onOpenGoToLine: () => events.push("goto"),
            onOpenSymbols: () => events.push("symbols"),
            onOpenProblems: () => events.push("problems"),
            onNextProblem: () => events.push("next-problem"),
            onPreviousProblem: () => events.push("prev-problem"),
            onToggleLineEnding: () => events.push("eol"),
            onChangeIndentStyle: () => events.push("indent"),
            onToggleSoftWrap: () => events.push("wrap"),
            onToggleShowWhitespace: () => events.push("ws"),
          }),
        ]),
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));

    assert.match(
      container.querySelector("[data-testid=file-editor-language-server-untrusted]")?.textContent ?? "",
      /runs code from this project/u,
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-testid=file-editor-language-server-dismiss]")!.click();
      container.querySelector<HTMLButtonElement>("[data-testid=file-editor-cursor]")!.click();
      container.querySelector<HTMLButtonElement>("[data-testid=file-editor-problems-trigger]")!.click();
      container.querySelector<HTMLButtonElement>("[data-testid=file-editor-next-problem]")!.click();
      container.querySelector<HTMLButtonElement>("[data-testid=file-editor-eol]")!.click();
      container.querySelector<HTMLButtonElement>("[data-testid=file-editor-symbol-item]")!.click();
    });

    assert.deepEqual(events, [
      "dismiss",
      "goto",
      "problems",
      "next-problem",
      "eol",
      "jump:alpha:3",
      "close-outline",
    ]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("attachLanguageServer delivers stop notification immediately if server exits before onStopped is registered", async () => {
  let stateListener: ((event: { state: "running" | "exited" | "failed"; message?: string }) => void) | null = null;
  const attachment = await attachLanguageServer({
    port: {
      connect: async () => ({
        status: "ready",
        connectionId: "conn-immediate-stop",
        serverName: "tiny-lsp",
        languageId: "typescript",
        rootUri: "file:///tmp/proj",
        reused: false,
      }),
      send: async () => undefined,
      release: async () => undefined,
      onDynamicMessage: () => () => ({ dispose: () => undefined }),
      onDynamicState: () => (listener) => {
        stateListener = listener;
        return { dispose: () => undefined };
      },
    },
    workspacePath: "/tmp/proj",
    workspaceIdentity: "local-immediate-stop",
    filePath: "/tmp/proj/a.ts",
    fileUri: "file:///tmp/proj/a.ts",
    clientExtensions: [],
  });
  assert.equal(attachment.status, "ready");
  if (attachment.status !== "ready") return;
  // Server exits BEFORE caller registers onStopped.
  stateListener?.({ state: "exited", message: "Language servers stopped: this folder is no longer trusted." });
  const received: string[] = [];
  attachment.onStopped((message) => received.push(message));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(received, ["Language servers stopped: this folder is no longer trusted."]);
  attachment.release();
});
