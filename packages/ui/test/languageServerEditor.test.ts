// Run from packages/ui with: pnpm exec tsx --test test/languageServerEditor.test.ts
// Language intelligence in the file editor (specs/file-editor.md, "Language intelligence") with
// real CodeMirror in jsdom, @codemirror/lsp-client and the real Local Host pool talking to a real
// stdio server script (packages/services/test/fixtures/tiny-lsp-server.mjs). Also: Escape-then-Tab,
// the shared Tree-sitter worker and the color picker's cleanup (P4a review).
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const globals = [
  "window", "Window", "document", "navigator", "Node", "Text", "HTMLElement", "HTMLInputElement", "Element", "MutationObserver", "getSelection",
  "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "KeyboardEvent", "MouseEvent", "Event", "Range", "DOMRect", "DOMParser",
  "DocumentFragment",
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

const { EditorState, EditorSelection } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { history, undo } = await import("@codemirror/commands");
const { forEachDiagnostic, nextDiagnostic } = await import("@codemirror/lint");
const { attachLanguageServer } = await import("../src/file-editor/codemirror/lsp/languageServerClients.js");
const { languageClientExtensions, languageFeatures } = await import("../src/file-editor/codemirror/lsp/languageFeatures.js");
const { requestCodeActions, runCodeAction, renameAt } = await import("../src/file-editor/codemirror/lsp/codeActions.js");
const { goToDefinition } = await import("../src/file-editor/codemirror/lsp/navigation.js");
const { buildFixRequest, formatFixRequest, serverDiagnosticsAt } = await import("../src/file-editor/codemirror/lsp/diagnostics.js");
const { sanitizeLanguageServerHtml } = await import("../src/file-editor/codemirror/lsp/sanitizeHtml.js");
const { applyTextEdits, planWorkspaceEdit, pathToFileUri } = await import("../src/file-editor/codemirror/lsp/workspaceEdit.js");
const { coreEditorExtensions } = await import("../src/file-editor/codemirror/editorExtensions.js");
const { acquireSharedTreeSitterWorker, sharedTreeSitterWorkerHandleCount } = await import("../src/file-editor/codemirror/sharedTreeSitterWorker.js");
const { colorSwatches, closeColorPicker, openColorPickerInput } = await import("../src/file-editor/codemirror/colorSwatches.js");
const { createLanguageServerService } = await import("../../services/src/language-servers/languageServerService.js");
type LanguageFeatureDeps = import("../src/file-editor/codemirror/lsp/languageFeatureDeps.js").LanguageFeatureDeps;
type DiagnosticFixRequest = import("../src/file-editor/codemirror/lsp/languageFeatureDeps.js").DiagnosticFixRequest;

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "services", "test", "fixtures", "tiny-lsp-server.mjs");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

interface Setup {
  view: InstanceType<typeof EditorView>;
  workspace: string;
  file: string;
  confirmations: Array<{ files: string[] }>;
  fixes: DiagnosticFixRequest[];
  opened: Array<{ path: string; line: number }>;
  reports: string[];
  release(): void;
}

async function withEditor(text: string, run: (setup: Setup) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-lsp-editor-")));
  const storage = join(root, "storage");
  const workspace = join(root, "project");
  await mkdir(storage, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(storage, "lsp.json"), JSON.stringify({ servers: { tiny: { command: process.execPath, args: [FIXTURE], extensionToLanguage: { ".tiny": "tiny" } } } }));
  const file = join(workspace, "main.tiny");
  await writeFile(file, text);
  const service = createLanguageServerService({ storageRoot: () => storage, isFolderTrusted: async () => true, watchFolderTrust: false });
  const confirmations: Array<{ files: string[] }> = [];
  const fixes: DiagnosticFixRequest[] = [];
  const opened: Array<{ path: string; line: number }> = [];
  const reports: string[] = [];
  const deps: LanguageFeatureDeps = {
    workspacePath: workspace,
    filePath: file,
    openFile: (path, line) => opened.push({ path, line }),
    async readFile(path) {
      try {
        const content = await readFile(path, "utf8");
        return { content, sha256: sha(content) };
      } catch (error) {
        return { error: String(error) };
      }
    },
    async writeFile(path, content, expected) {
      const current = await readFile(path, "utf8");
      if (sha(current) !== expected) return "conflict";
      await writeFile(path, content);
      return "saved";
    },
    hasUnsavedDraft: () => false,
    async confirmOtherFiles(request) {
      confirmations.push({ files: request.files });
      return true;
    },
    fixWithAgent: async (request) => {
      fixes.push(request);
      return true;
    },
    report: (message) => reports.push(message),
  };
  let view: InstanceType<typeof EditorView> | null = null;
  let release: (() => void) | null = null;
  try {
    const attachment = await attachLanguageServer({
      port: service,
      workspacePath: workspace,
      filePath: file,
      fileUri: pathToFileUri(file),
      clientExtensions: languageClientExtensions(),
    });
    assert.equal(attachment.status, "ready", attachment.status === "ready" ? "" : attachment.message);
    if (attachment.status !== "ready") return;
    release = attachment.release;
    view = new EditorView({
      parent: document.getElementById("root")!,
      state: EditorState.create({ doc: text, extensions: [history(), languageFeatures(attachment.client, attachment.uri, attachment.languageId, deps)] }),
    });
    await run({ view, workspace, file, confirmations, fixes, opened, reports, release: attachment.release });
  } finally {
    view?.destroy();
    release?.();
    await service.disposeAllAndWait();
    await rm(root, { recursive: true, force: true });
  }
}

function diagnostics(view: InstanceType<typeof EditorView>) {
  const found: Array<{ from: number; to: number; message: string; actions: string[] }> = [];
  forEachDiagnostic(view.state, (diagnostic, from, to) => found.push({ from, to, message: diagnostic.message, actions: (diagnostic.actions ?? []).map((action) => action.name) }));
  return found;
}

test("server diagnostics become lint markers with Quick fix and Fix with agent; F8 moves to them", async () => {
  await withEditor("def alpha\nalpha ERROR\n", async ({ view, fixes, workspace }) => {
    await until(() => diagnostics(view).length === 1, "diagnostics");
    const [first] = diagnostics(view);
    assert.equal(view.state.sliceDoc(first!.from, first!.to), "ERROR");
    assert.deepEqual(first!.actions, ["Quick fix…", "Fix with agent"]);
    view.dispatch({ selection: EditorSelection.cursor(0) });
    assert.equal(nextDiagnostic(view), true);
    assert.equal(view.state.selection.main.from, first!.from);

    // Typing moves the marker with the text before the server answers again.
    view.dispatch({ changes: { from: 0, insert: "// top\n" } });
    const moved = diagnostics(view)[0]!;
    assert.equal(view.state.sliceDoc(moved.from, moved.to), "ERROR");

    // Fix with agent: the file, position, severity, source, code, message and excerpt.
    const lsp = serverDiagnosticsAt(view.state, moved.from, moved.to)[0]!;
    const request = buildFixRequest(view, lsp, moved.from)!;
    assert.equal(request.line, 3);
    assert.equal(request.column, 7);
    assert.equal(request.severity, "error");
    const message = formatFixRequest(request, workspace);
    assert.match(message, /^Fix this problem in main\.tiny:3:7\./u);
    assert.match(message, /error \[tiny 2304\]: Cannot find name 'ERROR'\./u);
    assert.match(message, /3: alpha ERROR/u);
    // The marker's action sends it through the editor's callback.
    let applied = false;
    forEachDiagnostic(view.state, (diagnostic, from, to) => {
      if (!applied) {
        diagnostic.actions?.find((action) => action.name === "Fix with agent")?.apply(view, from, to);
        applied = true;
      }
    });
    await until(() => fixes.length === 1, "fix request");
    assert.equal(fixes[0]!.message, "Cannot find name 'ERROR'.");
  });
});

test("a refactoring implemented as a server command applies the server's edit; an unsolicited edit is refused", async () => {
  await withEditor("alpha beta\nsecond\n", async ({ view, reports }) => {
    const { LSPPlugin } = await import("@codemirror/lsp-client");
    await until(() => Boolean(LSPPlugin.get(view)?.client.serverCapabilities), "the server to initialize");
    const actions = await requestCodeActions(view, 0, 0, ["refactor"]);
    const upper = actions.find((action) => action.title === "Uppercase the first line");
    assert.ok(upper, actions.map((action) => action.title).join(", "));
    await runCodeAction(view, upper!);
    assert.equal(view.state.doc.toString(), "ALPHA BETA\nsecond\n");
    assert.deepEqual(reports.filter((report) => /could not apply/u.test(report)), [], "the command succeeded");
    undo(view);
    assert.equal(view.state.doc.toString(), "alpha beta\nsecond\n", "one undoable change");
    // Without a running command the Host answers the server itself: nothing changes.
    const plugin = LSPPlugin.get(view)!;
    plugin.client.notification("test/pushEdit", { uri: plugin.uri });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(view.state.doc.toString(), "alpha beta\nsecond\n");
  });
});

test("a code action applies its WorkspaceEdit as one undoable change", async () => {
  await withEditor("alpha ERROR\n", async ({ view }) => {
    await until(() => diagnostics(view).length === 1, "diagnostics");
    const marker = diagnostics(view)[0]!;
    const actions = await requestCodeActions(view, marker.from, marker.to);
    assert.deepEqual(actions.map((action) => action.title), ["Replace ERROR with OK", 'Add import from "./lib"', "Organize nothing"]);
    await runCodeAction(view, actions[0]!);
    assert.equal(view.state.doc.toString(), "alpha OK\n");
    undo(view);
    assert.equal(view.state.doc.toString(), "alpha ERROR\n");
    await runCodeAction(view, actions[1]!);
    assert.equal(view.state.doc.toString(), 'import { ERROR } from "./lib";\nalpha ERROR\n');
  });
});

test("rename changes this file in the draft and, after confirmation, other files on disk", async () => {
  await withEditor("def alpha\nalpha + alpha\n", async ({ view, workspace, confirmations, reports }) => {
    await writeFile(join(workspace, "other.txt"), "alpha is used here too\n");
    await until(() => view.state.field !== undefined, "view");
    await renameAt(view, 5, "gamma");
    assert.equal(view.state.doc.toString(), "def gamma\ngamma + gamma\n");
    assert.deepEqual(confirmations.map((entry) => entry.files), [[join(workspace, "other.txt")]]);
    assert.equal(await readFile(join(workspace, "other.txt"), "utf8"), "gamma is used here too\n");
    assert.match(reports.join("\n"), /Rename also changed 1 other file/u);
    undo(view);
    assert.equal(view.state.doc.toString(), "def alpha\nalpha + alpha\n", "the open file's rename is one undo step");
  });
});

test("after an accepted completion, Tab offers the server's Add import fix, then the next problem", async () => {
  const { offerHintsAfterAccept } = await import("../src/file-editor/codemirror/lsp/ghostHints.js");
  const { currentGhost, ghostTextField } = await import("../src/file-editor/codemirror/ghostText.js");
  const { StateEffect } = await import("@codemirror/state");
  await withEditor("const value = \nWARN\nlater ERROR\n", async ({ view }) => {
    view.dispatch({ effects: StateEffect.appendConfig.of(ghostTextField) });
    await until(() => diagnostics(view).length === 2, "initial diagnostics");
    // An accepted suggestion inserted a name the server does not know.
    view.dispatch({ changes: { from: 14, insert: "ERROR" }, selection: EditorSelection.cursor(19), userEvent: "input.complete" });
    offerHintsAfterAccept(view, 14, 19);
    await until(() => currentGhost(view.state).hint !== null, "import hint");
    assert.equal(currentGhost(view.state).hint?.label, 'Add import from "./lib"');
    currentGhost(view.state).hint!.apply(view);
    await until(() => view.state.doc.toString().startsWith('import { ERROR } from "./lib";\n'), "import applied");
    await until(() => currentGhost(view.state).hint?.label.startsWith("Next problem") === true, "jump hint");
    assert.equal(currentGhost(view.state).hint?.label, "Next problem, line 4");
  });
});

test("go to definition moves the cursor in the same file", async () => {
  await withEditor("alpha()\n\ndef alpha\n", async ({ view }) => {
    await (await import("@codemirror/lsp-client")).LSPPlugin.get(view)!.client.initializing;
    view.dispatch({ selection: EditorSelection.cursor(1) });
    assert.equal(goToDefinition(view), true);
    await until(() => view.state.selection.main.from === view.state.doc.toString().indexOf("alpha", 5), "definition");
  });
});

test("in an untrusted folder the editor gets no server and says why", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-lsp-untrusted-")));
  const storage = join(root, "storage");
  const workspace = join(root, "project");
  await mkdir(storage, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(storage, "lsp.json"), JSON.stringify({ servers: { tiny: { command: process.execPath, args: [FIXTURE], extensionToLanguage: { ".tiny": "tiny" } } } }));
  await writeFile(join(workspace, "a.tiny"), "x\n");
  const asked: string[] = [];
  const service = createLanguageServerService({
    storageRoot: () => storage,
    isFolderTrusted: async (target) => {
      asked.push(target.workspacePath);
      return false;
    },
    watchFolderTrust: false,
  });
  try {
    const attachment = await attachLanguageServer({
      port: service,
      workspacePath: workspace,
      filePath: join(workspace, "a.tiny"),
      fileUri: pathToFileUri(join(workspace, "a.tiny")),
      clientExtensions: languageClientExtensions(),
    });
    assert.equal(attachment.status, "untrusted");
    assert.match(attachment.status === "untrusted" ? attachment.message : "", /Trust this folder/u);
    assert.deepEqual(asked, [workspace]);
    assert.equal((await service.listServers({})).servers.find((entry) => entry.name === "tiny")?.running, 0);
  } finally {
    await service.disposeAllAndWait();
    await rm(root, { recursive: true, force: true });
  }
});

test("hover documentation HTML is sanitized", () => {
  const cleaned = sanitizeLanguageServerHtml(
    '<p onclick="x()">Hi <strong>there</strong><script>alert(1)</script><img src=x onerror=y><a href="javascript:evil()">link</a><a href="https://example.com">ok</a><code class="language-ts">x</code></p>',
  );
  assert.equal(
    cleaned,
    '<p>Hi <strong>there</strong><a>link</a><a href="https://example.com" rel="noopener noreferrer" target="_blank">ok</a><code class="language-ts">x</code></p>',
  );
});

test("WorkspaceEdit planning lists file operations and applies text edits", () => {
  const plan = planWorkspaceEdit({
    documentChanges: [
      { textDocument: { uri: "file:///p/a.ts", version: 1 }, edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "B" }] },
      { kind: "rename", oldUri: "file:///p/x.ts", newUri: "file:///p/y.ts" },
    ],
  });
  assert.deepEqual([...plan.files.keys()], ["file:///p/a.ts"]);
  assert.deepEqual(plan.unsupported, ["rename file:///p/x.ts → file:///p/y.ts"]);
  assert.equal(applyTextEdits("abc\ndef\n", [
    { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } }, newText: "XYZ" },
    { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } }, newText: "" },
  ]), "ac\nXYZ\n");
  assert.equal(applyTextEdits("abc", [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "" },
    { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 3 } }, newText: "" },
  ]), null, "overlapping edits are refused");
});

test("Escape then Tab leaves the editor instead of indenting (Tab alone indents)", () => {
  const view = new EditorView({ parent: document.getElementById("root")!, state: EditorState.create({ doc: "x", extensions: [coreEditorExtensions()] }) });
  try {
    const key = (name: string, code: number) => {
      const event = new dom.window.KeyboardEvent("keydown", { key: name, keyCode: code, bubbles: true, cancelable: true });
      view.contentDOM.dispatchEvent(event);
      return event;
    };
    view.dispatch({ selection: EditorSelection.cursor(0) });
    const tab = key("Tab", 9);
    assert.equal(tab.defaultPrevented, true);
    assert.equal(view.state.doc.toString(), "  x", "Tab indents");
    key("Escape", 27);
    const released = key("Tab", 9);
    assert.equal(released.defaultPrevented, false, "the browser moves focus");
    assert.equal(view.state.doc.toString(), "  x", "no indentation was inserted");
  } finally {
    view.destroy();
  }
});

test("one Tree-sitter worker is shared by all editors and ends after the last one", () => {
  let created = 0;
  let terminated = 0;
  const posted: unknown[] = [];
  const listeners: Array<(event: MessageEvent) => void> = [];
  const create = () => {
    created += 1;
    return {
      postMessage: (message: unknown) => posted.push(message),
      addEventListener: (type: string, listener: (event: MessageEvent) => void) => {
        if (type === "message") listeners.push(listener);
      },
      terminate: () => {
        terminated += 1;
      },
    } as never;
  };
  const first = acquireSharedTreeSitterWorker(create);
  const second = acquireSharedTreeSitterWorker(create);
  assert.equal(created, 1);
  assert.equal(sharedTreeSitterWorkerHandleCount(), 2);
  const received: string[] = [];
  first.addEventListener("message", () => received.push("first"));
  second.addEventListener("message", () => received.push("second"));
  listeners[0]!({ data: { type: "ready" } } as MessageEvent);
  assert.deepEqual(received, ["first", "second"], "messages reach every view (each filters by docId)");
  first.postMessage({ type: "close", docId: "a" });
  first.terminate();
  assert.equal(terminated, 0);
  second.terminate();
  assert.equal(sharedTreeSitterWorkerHandleCount(), 0);
  assert.equal(posted.length, 1);
});

test("the color picker's hidden input is removed when the picker is cancelled or the editor closes", async () => {
  const view = new EditorView({ parent: document.getElementById("root")!, state: EditorState.create({ doc: "a { color: #ff0000; }", extensions: [colorSwatches()] }) });
  try {
    const swatch = view.dom.querySelector<HTMLElement>(".cm-color-swatch")!;
    swatch.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    const input = openColorPickerInput();
    assert.ok(input && input.isConnected, "the picker's input exists while it is open");
    input.dispatchEvent(new dom.window.Event("cancel"));
    assert.equal(input.isConnected, false, "cancel removes it");
    assert.equal(openColorPickerInput(), null);

    swatch.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    const second = openColorPickerInput()!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    document.body.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true }));
    assert.equal(second.isConnected, false, "a click elsewhere removes it");

    swatch.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    const third = openColorPickerInput()!;
    view.destroy();
    assert.equal(third.isConnected, false, "closing the editor removes it");
  } finally {
    closeColorPicker();
    if (view.dom.isConnected) view.destroy();
  }
});
