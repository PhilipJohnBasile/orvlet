// Row 1308 (specs/find-in-files.md): real Host search/read/write, combined editable excerpts,
// live diff, compare-and-swap save, stale result rejection and explicit editor bounds.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/findInFilesMultiBuffer.v153Row1308.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { EditorSelection, Transaction } from "@codemirror/state";
import { undo, redo, isolateHistory } from "@codemirror/commands";
import { selectSelectionMatches } from "@codemirror/search";
import { createFileService } from "../../services/src/file/fileService.ts";
import { FindInFilesMultiBuffer, FIND_IN_FILES_MULTIBUFFER_MAX_FILES } from "../src/find-in-files/FindInFilesMultiBuffer.v153Row1308.js";
import { FindInFilesPanel } from "../src/find-in-files/FindInFilesPanel.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { getFileEditorDraftKey, isDraftDirty, useFileEditorDraftStore } from "../src/lib/fileEditor.js";
import type { WorkspaceFindFile } from "@orvlet/shared";

Object.defineProperty(globalThis, "Window", { value: testDom.window.Window, configurable: true });
Object.defineProperty(testDom.window.Range.prototype, "getClientRects", { value: () => [], configurable: true });
Object.defineProperty(testDom.window.Range.prototype, "getBoundingClientRect", {
  value: () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }),
  configurable: true,
});

function mount() {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  return { root, container };
}

function query<T extends HTMLElement = HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  // Bounded by wall-clock time, not iteration count, so a loaded machine
  // (regex worker start, CodeMirror mount) gets the same budget as an idle one.
  const deadline = Date.now() + 15_000;
  while (!predicate() && Date.now() < deadline) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  }
  assert.ok(predicate(), what);
}

async function typeInput(testId: string, value: string): Promise<void> {
  const input = query<HTMLInputElement>(`[data-testid="${testId}"]`);
  assert.ok(input);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

function editorView(): EditorView {
  const content = query<HTMLElement>('[data-testid="find-in-files-combined-editor-host"] .cm-content');
  assert.ok(content, "combined result CodeMirror content exists");
  const view = EditorView.findFromDOM(content);
  assert.ok(view, "combined content belongs to a CodeMirror view");
  return view;
}

test("normal Find entry opens one combined editor, cross-file selections/Undo, all-file diff and partial CAS save", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "orvlet-find-multibuffer-"));
  await mkdir(join(workspaceRoot, "src"));
  const aPath = join(workspaceRoot, "src", "a.ts");
  const bPath = join(workspaceRoot, "src", "b.ts");
  const aBase = "// hidden pre\nconst oldName = oldName;\n// hidden middle\nexport { oldName };\n// hidden tail\n";
  const bBase = "// b hidden\nimport { oldName } from './a';\n// b tail\n";
  await writeFile(aPath, aBase.replaceAll("\n", "\r\n"));
  await writeFile(bPath, bBase);
  const service = createFileService();
  const { root } = mount();
  const keys = [aPath, bPath].map((path) => getFileEditorDraftKey({ workspacePath: workspaceRoot, path }));
  try {
    await act(async () => root.render(<OrvletIntlProvider><FindInFilesPanel fileService={service} workspaceRoot={workspaceRoot}
      onOpenFile={() => undefined} confirm={async () => true} /></OrvletIntlProvider>));
    await typeInput("find-in-files-query", "old(Name)");
    await act(async () => query('[data-testid="find-in-files-regex"]')!.click());
    await act(async () => query('[data-testid="find-in-files-search"]')!.click());
    await waitFor(() => /4 matches in 2 files/u.test(query('[data-testid="find-in-files-summary"]')?.textContent ?? ""), "regex search completes");
    await act(async () => query('[data-testid="find-in-files-open-editor"]')!.click());
    await waitFor(() => Boolean(query('[data-testid="find-in-files-combined-editor-host"] .cm-content')), "the combined CodeMirror mounts");
    const view = editorView();
    assert.equal(document.querySelectorAll('[data-testid="find-in-files-combined-editor-host"] .cm-editor').length, 1, "one editor spans every file");
    assert.equal(document.querySelectorAll('[data-find-excerpt-path]').length, 3, "multiple hits on one matching line share one excerpt");
    assert.equal(document.querySelectorAll('[data-find-excerpt-path="src/a.ts"]').length, 2);
    assert.equal(document.querySelectorAll('[data-find-excerpt-path="src/b.ts"]').length, 1);
    assert.doesNotMatch(view.state.doc.toString(), /hidden|tail/u, "only matching lines are projected");
    assert.equal(document.querySelectorAll('.cm-find-in-files-result-match').length, 4);
    const offset = view.state.doc.toString().indexOf("oldName");
    await act(async () => view.dispatch({ selection: EditorSelection.single(offset, offset + 7) }));
    assert.equal(selectSelectionMatches(view), true, "select all selected occurrences uses the real CodeMirror command");
    assert.equal(view.state.selection.ranges.length, 4, "multiple selections span both files");
    await act(async () => view.dispatch(view.state.changeByRange((range) => ({
      changes: { from: range.from, to: range.to, insert: "newName" }, range: EditorSelection.cursor(range.from + 7),
    })), { annotations: [Transaction.userEvent.of("input.type"), isolateHistory.of("full")] }));
    const aNew = aBase.replaceAll("oldName", "newName");
    const bNew = bBase.replaceAll("oldName", "newName");
    assert.equal(useFileEditorDraftStore.getState().drafts[keys[0]!]!.text, aNew, "all hidden source lines remain intact");
    assert.equal(useFileEditorDraftStore.getState().drafts[keys[1]!]!.text, bNew);
    assert.equal(await readFile(aPath, "utf8"), aBase.replaceAll("\n", "\r\n"), "editing remains a draft");
    await act(async () => assert.equal(undo(view), true));
    assert.equal(useFileEditorDraftStore.getState().drafts[keys[0]!]!.text, aBase);
    assert.equal(useFileEditorDraftStore.getState().drafts[keys[1]!]!.text, bBase, "one Undo restores both files");
    await act(async () => assert.equal(redo(view), true));
    assert.equal(useFileEditorDraftStore.getState().drafts[keys[0]!]!.text, aNew);
    assert.equal(useFileEditorDraftStore.getState().drafts[keys[1]!]!.text, bNew);

    const before = view.state.doc.toString();
    const separator = before.indexOf("\n");
    await act(async () => view.dispatch({ changes: [
      { from: 0, insert: "rejected" }, { from: separator, to: separator + 1, insert: "" },
    ] }));
    assert.equal(view.state.doc.toString(), before, "a separator crossing refuses the entire transaction");
    assert.equal(useFileEditorDraftStore.getState().drafts[keys[0]!]!.text, aNew);
    await act(async () => query('[data-testid="find-in-files-multibuffer-preview"]')!.click());
    assert.ok(query('[data-find-diff-path="src/a.ts"]'));
    assert.ok(query('[data-find-diff-path="src/b.ts"]'), "preview includes every dirty file");
    await act(async () => query('[data-testid="find-in-files-multibuffer-preview"]')!.click());
    assert.equal(editorView(), view, "preview preserves the same editor/history");
    await act(async () => query('[data-testid="find-in-files-multibuffer-save"]')!.click());
    await waitFor(() => /Saved 2 of 2/u.test(query('[data-testid="find-in-files-multibuffer-save-status"]')?.textContent ?? ""), "both snapshots save");
    assert.equal(await readFile(aPath, "utf8"), aNew.replaceAll("\n", "\r\n"), "CRLF is retained");
    assert.equal(await readFile(bPath, "utf8"), bNew, "LF is retained");

    // Inserting a line in the first excerpt shifts later source positions, without exposing hidden lines.
    await act(async () => view.dispatch({ changes: { from: 0, insert: "// inserted\n" }, annotations: isolateHistory.of("full") }));
    const exportOffset = view.state.doc.toString().indexOf("export");
    await act(async () => view.dispatch({ changes: { from: exportOffset, insert: "/* mapped */" } }));
    assert.equal(useFileEditorDraftStore.getState().drafts[keys[0]!]!.text, aNew.replace("const", "// inserted\nconst").replace("export", "/* mapped */export"), "later excerpt still maps to its source after shifts");
    const bOffset = view.state.doc.toString().indexOf("import");
    await act(async () => view.dispatch({ changes: { from: bOffset, insert: "/* local */" } }));
    await writeFile(bPath, "external edit\n");
    await act(async () => query('[data-testid="find-in-files-multibuffer-save"]')!.click());
    await waitFor(() => /Saved 1 of 2/u.test(query('[data-testid="find-in-files-multibuffer-save-status"]')?.textContent ?? ""), "partial success is reported");
    assert.match(query('[data-testid="find-in-files-multibuffer-save-status"]')!.textContent ?? "", /src\/b.ts changed since/u);
    assert.equal(await readFile(bPath, "utf8"), "external edit\n");
    assert.equal(isDraftDirty(useFileEditorDraftStore.getState().drafts[keys[0]!]!), false);
    assert.ok(isDraftDirty(useFileEditorDraftStore.getState().drafts[keys[1]!]));
    assert.match(useFileEditorDraftStore.getState().drafts[keys[1]!]!.text, /local/u);
  } finally {
    await act(async () => root.unmount()); service.disposeAll();
    for (const key of keys) useFileEditorDraftStore.getState().discard(key);
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("existing draft owner fences stale edits, isolates identities and retains newer edits during explicit save", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "orvlet-find-owner-"));
  const path = join(workspaceRoot, "a.ts");
  const original = "// hidden\nconst needle = 1;\n// tail\n";
  await writeFile(path, original);
  const service = createFileService();
  const identity = "  remote:worker6-synthetic  ";
  const key = getFileEditorDraftKey({ workspacePath: workspaceRoot, workspaceIdentity: identity, path });
  const otherKey = getFileEditorDraftKey({ workspacePath: workspaceRoot, workspaceIdentity: "remote:other-synthetic", path });
  const { root } = mount();
  let release: (() => void) | undefined;
  let started = false;
  let writes = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const scopedService = {
    readWorkspaceTextFile: service.readWorkspaceTextFile,
    writeWorkspaceTextFile: async (request: Parameters<typeof service.writeWorkspaceTextFile>[0]) => {
      writes += 1; started = true; await gate; return service.writeWorkspaceTextFile(request);
    },
  };
  try {
    const found = await service.findInWorkspaceFiles?.({ workspaceRoot, query: "needle", isRegex: false, caseSensitive: true, wholeWord: false });
    assert.equal(found?.status, "ok");
    const files = found!.files;
    assert.equal(key, getFileEditorDraftKey({ workspacePath: "unused path", workspaceIdentity: identity.trim(), path }), "trimmed identity is authoritative");
    const read = await service.readWorkspaceTextFile({ workspaceRoot, path });
    assert.equal(read.status, "ok");
    if (read.status !== "ok") throw new Error("fixture read refused");
    useFileEditorDraftStore.getState().load(otherKey, read.content, read.version, false);
    useFileEditorDraftStore.getState().setText(otherKey, "other workspace private draft\n");
    await act(async () => root.render(<OrvletIntlProvider><FindInFilesMultiBuffer fileService={scopedService} workspaceRoot={workspaceRoot}
      workspaceIdentity={identity} files={files} onBack={() => undefined} /></OrvletIntlProvider>));
    await waitFor(() => Boolean(query('[data-testid="find-in-files-combined-editor-host"] .cm-content')), "combined owner view mounts");
    const stale = editorView();
    // Change the accepted owner before React can refresh this view, then attempt an old-view edit.
    await act(async () => {
      useFileEditorDraftStore.getState().setText(key, "// external draft\n" + original);
      stale.dispatch({ changes: { from: 0, insert: "must not overwrite" } });
    });
    assert.equal(useFileEditorDraftStore.getState().drafts[key]!.text, "// external draft\n" + original);
    await waitFor(() => editorView() !== stale, "external owner change resets the derived view/history");
    const current = editorView();
    assert.match(current.state.doc.toString(), /hidden/u, "dirty owner is shown as a full-draft fallback");
    assert.match(query('[data-find-excerpt-path="a.ts"]')!.textContent ?? "", /Full draft/u);
    assert.equal(query('.cm-find-in-files-result-match'), null, "stale Host locations are hidden");
    assert.equal(undo(current), false, "prior projection history cannot undo another editor's draft");
    assert.equal(useFileEditorDraftStore.getState().drafts[otherKey]!.text, "other workspace private draft\n");

    const snapshot = useFileEditorDraftStore.getState().drafts[key]!.text;
    await act(async () => query('[data-testid="find-in-files-multibuffer-save"]')!.click());
    await waitFor(() => started, "explicit save snapshots before awaiting Host");
    await act(async () => current.dispatch({ changes: { from: current.state.doc.length, insert: "// newer local edit\n" } }));
    await act(async () => query('[data-testid="find-in-files-multibuffer-save"]')!.click());
    assert.equal(writes, 1, "duplicate save is not admitted while a save runs");
    release!();
    await waitFor(() => /Saved 1 of 1/u.test(query('[data-testid="find-in-files-multibuffer-save-status"]')?.textContent ?? ""), "snapshot save completes");
    assert.equal(await readFile(path, "utf8"), snapshot, "only the explicit snapshot is written");
    const draft = useFileEditorDraftStore.getState().drafts[key]!;
    assert.equal(draft.baseText, snapshot);
    assert.equal(draft.text, snapshot + "// newer local edit\n");
    assert.ok(isDraftDirty(draft), "newer concurrent edits remain dirty after completion");
    assert.equal(useFileEditorDraftStore.getState().drafts[otherKey]!.text, "other workspace private draft\n");
  } finally {
    release?.(); await act(async () => root.unmount()); service.disposeAll();
    for (const draftKey of [key, otherKey]) useFileEditorDraftStore.getState().discard(draftKey);
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("opening preserves a dirty draft only for the searched base, and reports a changed-base draft as omitted", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "orvlet-find-dirty-open-"));
  const a = join(workspaceRoot, "a.ts"), b = join(workspaceRoot, "b.ts");
  await writeFile(a, "hidden\nneedle\n"); await writeFile(b, "needle\n");
  const service = createFileService();
  const keys = [a, b].map((path) => getFileEditorDraftKey({ workspacePath: workspaceRoot, path }));
  const { root } = mount();
  try {
    const found = await service.findInWorkspaceFiles?.({ workspaceRoot, query: "needle", isRegex: false, caseSensitive: true, wholeWord: false });
    assert.equal(found?.status, "ok");
    for (const [index, path] of [a, b].entries()) {
      const read = await service.readWorkspaceTextFile({ workspaceRoot, path });
      assert.equal(read.status, "ok"); if (read.status !== "ok") throw new Error("fixture read refused");
      useFileEditorDraftStore.getState().load(keys[index]!, read.content, index === 0 ? read.version : { ...read.version, sha256: "different-base" }, false);
      useFileEditorDraftStore.getState().setText(keys[index]!, "preserved local draft\n" + read.content);
    }
    await act(async () => root.render(<OrvletIntlProvider><FindInFilesMultiBuffer fileService={service} workspaceRoot={workspaceRoot}
      files={found!.files} onBack={() => undefined} /></OrvletIntlProvider>));
    await waitFor(() => Boolean(query('[data-find-buffer-skipped="b.ts"]')), "different-base dirty draft is omitted");
    await waitFor(() => Boolean(query('[data-find-excerpt-path="a.ts"]')), "same-base dirty draft opens");
    assert.match(editorView().state.doc.toString(), /preserved local draft\nhidden/u);
    assert.match(query('[data-find-excerpt-path="a.ts"]')!.textContent ?? "", /Full draft/u);
    assert.equal(query('.cm-find-in-files-result-match'), null);
    assert.equal(query('[data-find-excerpt-path="b.ts"]'), null);
    assert.match(query('[data-testid="find-in-files-multibuffer-status"]')!.textContent ?? "", /Loaded 1 files; 1 could not/u);
    assert.match(useFileEditorDraftStore.getState().drafts[keys[1]!]!.text, /preserved local draft/u);
  } finally {
    await act(async () => root.unmount()); service.disposeAll(); for (const key of keys) useFileEditorDraftStore.getState().discard(key);
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("a changed service/workspace identity hides the previous batch before replacement reads finish", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "orvlet-find-owner-load-"));
  const path = join(workspaceRoot, "a.ts"); await writeFile(path, "needle\n");
  const service = createFileService();
  const oldIdentity = "remote:old", newIdentity = "remote:new";
  const oldKey = getFileEditorDraftKey({ workspacePath: workspaceRoot, workspaceIdentity: oldIdentity, path });
  const newKey = getFileEditorDraftKey({ workspacePath: workspaceRoot, workspaceIdentity: newIdentity, path });
  const { root } = mount(); let release: (() => void) | undefined; let readStarted = false; let writes = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const nextService = {
    readWorkspaceTextFile: async (request: Parameters<typeof service.readWorkspaceTextFile>[0]) => { readStarted = true; await gate; return service.readWorkspaceTextFile(request); },
    writeWorkspaceTextFile: async (request: Parameters<typeof service.writeWorkspaceTextFile>[0]) => { writes += 1; return service.writeWorkspaceTextFile(request); },
  };
  try {
    const found = await service.findInWorkspaceFiles?.({ workspaceRoot, query: "needle", isRegex: false, caseSensitive: true, wholeWord: false });
    assert.equal(found?.status, "ok");
    const render = (fileService: typeof service | typeof nextService, workspaceIdentity: string) => root.render(<OrvletIntlProvider><FindInFilesMultiBuffer
      fileService={fileService} workspaceRoot={workspaceRoot} workspaceIdentity={workspaceIdentity} files={found!.files} onBack={() => undefined} /></OrvletIntlProvider>);
    await act(async () => render(service, oldIdentity));
    await waitFor(() => Boolean(query('[data-testid="find-in-files-combined-editor-host"] .cm-content')), "old owner batch loads");
    await act(async () => editorView().dispatch({ changes: { from: 0, insert: "old owner private " } }));
    await act(async () => render(nextService, newIdentity));
    await waitFor(() => readStarted, "new owner read is pending");
    assert.equal(query('[data-testid="find-in-files-combined-editor-host"]'), null, "old owner editor disappears immediately");
    assert.equal(query<HTMLButtonElement>('[data-testid="find-in-files-multibuffer-save"]')!.disabled, true);
    assert.equal(useFileEditorDraftStore.getState().drafts[newKey], undefined);
    assert.match(useFileEditorDraftStore.getState().drafts[oldKey]!.text, /old owner private/u);
    assert.equal(writes, 0);
    release!();
    await waitFor(() => Boolean(query('[data-testid="find-in-files-combined-editor-host"] .cm-content')), "new owner loads independently");
    assert.equal(editorView().state.doc.toString(), "needle");
    assert.equal(useFileEditorDraftStore.getState().drafts[newKey]!.text, "needle\n");
    assert.match(useFileEditorDraftStore.getState().drafts[oldKey]!.text, /old owner private/u);
  } finally {
    release?.(); await act(async () => root.unmount()); service.disposeAll();
    for (const key of [oldKey, newKey]) useFileEditorDraftStore.getState().discard(key);
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("stale results and oversized multi-buffers never become a partial editable set", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "orvlet-find-multibuffer-bounds-"));
  await writeFile(join(workspaceRoot, "source.ts"), "needle\n");
  const service = createFileService();
  const open = document.getElementById("root")!;
  let staleRoot = createRoot(open);
  const keys: string[] = [];
  try {
    const found = await service.findInWorkspaceFiles?.({
      workspaceRoot,
      query: "needle",
      isRegex: false,
      caseSensitive: true,
      wholeWord: false,
    });
    assert.ok(found?.status === "ok");
    const resultFile = found.files[0]!;
    await writeFile(resultFile.path, "changed before editor open\n");
    keys.push(getFileEditorDraftKey({ workspacePath: workspaceRoot, path: resultFile.path }));
    await act(async () =>
      staleRoot.render(
        <OrvletIntlProvider>
          <FindInFilesMultiBuffer fileService={service} workspaceRoot={workspaceRoot} files={[resultFile]} onBack={() => undefined} />
        </OrvletIntlProvider>,
      ),
    );
    await waitFor(() => Boolean(query('[data-find-buffer-skipped="source.ts"]')), "a file changed since search is omitted");
    assert.equal(query('[data-testid="find-in-files-combined-editor-host"]'), null);

    await act(async () => staleRoot.unmount());
    staleRoot = createRoot(open);
    let readCalls = 0;
    const boundedService = {
      readWorkspaceTextFile: async (request: { workspaceRoot: string; path: string }) => {
        readCalls += 1;
        return service.readWorkspaceTextFile(request);
      },
      writeWorkspaceTextFile: service.writeWorkspaceTextFile,
    };
    const tooMany = Array.from({ length: FIND_IN_FILES_MULTIBUFFER_MAX_FILES + 1 }, (_, index) => ({
      ...resultFile,
      path: join(workspaceRoot, `copy-${index}.ts`),
      relativePath: `copy-${index}.ts`,
    })) as WorkspaceFindFile[];
    await act(async () =>
      staleRoot.render(
        <OrvletIntlProvider>
          <FindInFilesMultiBuffer fileService={boundedService} workspaceRoot={workspaceRoot} files={tooMany} onBack={() => undefined} />
        </OrvletIntlProvider>,
      ),
    );
    await waitFor(() => Boolean(query('[data-testid="find-in-files-multibuffer-status"]')), "the file bound is reported");
    assert.equal(readCalls, 0, "the full open is refused before any file reads");
    assert.match(query('[data-testid="find-in-files-multibuffer-status"]')!.textContent ?? "", /100 files/u);

    await act(async () => staleRoot.unmount());
    staleRoot = createRoot(open);
    const tooManyBytes = Array.from({ length: 33 }, (_, index) => ({
      ...resultFile,
      path: join(workspaceRoot, `sized-${index}.ts`),
      relativePath: `sized-${index}.ts`,
      version: { ...resultFile.version, size: 2 * 1024 * 1024 },
    })) as WorkspaceFindFile[];
    await act(async () =>
      staleRoot.render(
        <OrvletIntlProvider>
          <FindInFilesMultiBuffer fileService={boundedService} workspaceRoot={workspaceRoot} files={tooManyBytes} onBack={() => undefined} />
        </OrvletIntlProvider>,
      ),
    );
    await waitFor(() => /64 MB/u.test(query('[data-testid="find-in-files-multibuffer-status"]')?.textContent ?? ""), "the aggregate byte bound is reported");
    assert.equal(readCalls, 0, "the byte bound also refuses before any file reads");
  } finally {
    await act(async () => staleRoot.unmount());
    service.disposeAll();
    for (const key of keys) useFileEditorDraftStore.getState().discard(key);
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});
