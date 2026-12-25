// Run from packages/ui with: pnpm exec tsx --test test/editSuggestions.test.ts
// Edit suggestions (specs/edit-suggestions.md) with real CodeMirror in jsdom: the request after a
// pause with the recent edit, the preview (struck-through removed lines, added-lines widget), Tab
// applies one undoable change, Escape and typing dismiss, the stale-result rule, ghost text wins.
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
const { history, undo } = await import("@codemirror/commands");
const ghost = await import("../src/file-editor/codemirror/ghostText.js");
const edits = await import("../src/file-editor/codemirror/editSuggestions.js");
const { coreEditorExtensions } = await import("../src/file-editor/codemirror/editorExtensions.js");
type GhostResponse = import("../src/file-editor/codemirror/ghostText.js").GhostResponse;
type EditRequest = import("../src/file-editor/codemirror/editSuggestions.js").EditSuggestionRequest;
type EditResponse = import("../src/file-editor/codemirror/editSuggestions.js").EditSuggestionResponse;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(doc: string, cursor: number, answer: (request: EditRequest) => EditResponse | Promise<EditResponse>, completion: () => GhostResponse | Promise<GhostResponse> = () => ({ status: "none" }), onResult?: (result: Extract<EditResponse, { status: "ok" }>) => void, feedback?: { onError(message: string): void; onBusyChange(busy: boolean): void }) {
  const requests: EditRequest[] = [];
  const cancelled: string[] = [];
  const editSource = {
    delayMs: 60,
    request: async (request: EditRequest) => {
      requests.push(request);
      return answer(request);
    },
    cancel: (id: string) => cancelled.push(id),
    onResult,
    ...feedback,
  };
  const view = new EditorView({
    parent: document.getElementById("root")!,
    state: EditorState.create({
      doc,
      selection: EditorSelection.cursor(cursor),
      extensions: [
        coreEditorExtensions(),
        history(),
        feedback ? edits.editSuggestions({ ...editSource, completionShown: () => false }) : ghost.ghostText(
          { delayMs: 30, request: async () => completion(), cancel: () => undefined },
          editSource,
        ),
      ],
    }),
  });
  return { view, requests, cancelled };
}

function type(view: InstanceType<typeof EditorView>, text: string) {
  const head = view.state.selection.main.head;
  view.dispatch({ changes: { from: head, insert: text }, selection: EditorSelection.cursor(head + text.length), userEvent: "input.type" });
}

function deleteBackward(view: InstanceType<typeof EditorView>, count: number) {
  const head = view.state.selection.main.head;
  view.dispatch({ changes: { from: head - count, to: head }, selection: EditorSelection.cursor(head - count), userEvent: "delete.backward" });
}

function key(view: InstanceType<typeof EditorView>, name: string, code: number) {
  const event = new dom.window.KeyboardEvent("keydown", { key: name, keyCode: code, bubbles: true, cancelable: true });
  view.contentDOM.dispatchEvent(event);
  return event;
}

const DOC = "const a = fetchUser(1);\nconst b = fetchUser(2);\nconst c = fetchUser(3);\nlog(a);\n";

test("only the current edit request may publish rejection or release busy feedback", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    for (const scenario of ["cancelled", "replaced", "destroyed", "current"] as const) {
      const failures: Array<(reason: Error) => void> = [];
      const errors: string[] = [];
      const busy: boolean[] = [];
      const editor = setup(DOC, 10, () => new Promise<EditResponse>((_resolve, reject) => {
        failures.push(reject);
      }), undefined, undefined, {
        onError: (message) => errors.push(message),
        onBusyChange: (value) => busy.push(value),
      });
      let destroyed = false;
      try {
        type(editor.view, "x");
        t.mock.timers.tick(35);
        await flush();
        t.mock.timers.tick(100);
        await flush();
        assert.equal(editor.requests.length, 1, scenario);
        assert.deepEqual(busy, [true], scenario);
        const oldId = editor.requests[0]!.requestId;
        if (scenario === "cancelled") {
          editor.view.dispatch({ selection: EditorSelection.cursor(0) });
        } else if (scenario === "replaced") {
          type(editor.view, "y");
          t.mock.timers.tick(35);
          await flush();
          t.mock.timers.tick(1_600); // The actual production rate limit admits the replacement.
          await flush();
          assert.equal(editor.requests.length, 2);
          assert.notEqual(editor.requests[1]!.requestId, oldId);
        } else if (scenario === "destroyed") {
          editor.view.destroy();
          destroyed = true;
        }
        if (scenario !== "current") assert.deepEqual(editor.cancelled, [oldId], scenario);
        const busyBeforeRejection = [...busy];
        failures[0]!(new Error(`${scenario} rejection`));
        await flush();
        if (scenario === "current") {
          assert.deepEqual(errors, ["current rejection"]);
          assert.deepEqual(busy, [true, false]);
        } else {
          assert.deepEqual(errors, [], `${scenario} request cannot publish an error`);
          assert.deepEqual(busy, busyBeforeRejection, `${scenario} request cannot release another owner`);
        }
        if (scenario === "replaced") {
          assert.deepEqual(busy, [true, false, true], "the replacement remains busy");
          failures[1]!(new Error("replacement rejection"));
          await flush();
          assert.deepEqual(errors, ["replacement rejection"]);
          assert.deepEqual(busy, [true, false, true, false]);
        }
      } finally {
        if (!destroyed) editor.view.destroy();
      }
    }
  } finally {
    t.mock.timers.reset();
  }
});

test("only a current changed edit preview reports its measured verifier observations", async () => {
  const observed: Array<Extract<EditResponse, { status: "ok" }>> = [];
  const result = { mechanism: "draft-model" as const, draftModelId: "fixture-small-draft", acceptedTokens: 12, rejectedTokens: 3 };
  const current = setup(DOC, 10, (r) => ({ status: "ok", region: r.region.replace("fetchUser(2)", "getUser(2)"), latencyMs: 23, speculation: result }), undefined, (r) => observed.push(r));
  try {
    type(current.view, "x");
    await sleep(140);
    assert.equal(observed.length, 1);
    assert.equal(observed[0]!.latencyMs, 23);
    assert.deepEqual(observed[0]!.speculation, result);
    assert.equal(edits.currentEditSuggestion(current.view.state) !== null, true);
  } finally { current.view.destroy(); }
  for (const stale of ["document", "cursor", "unchanged"]) {
    let finish!: (r: EditResponse) => void;
    const pending = setup(DOC, 10, () => new Promise<EditResponse>((resolve) => { finish = resolve; }), undefined, (r) => observed.push(r));
    try {
      type(pending.view, "x");
      await sleep(140);
      assert.equal(pending.requests.length, 1);
      if (stale === "document") pending.view.dispatch({ changes: { from: 0, insert: "// changed\n" } });
      if (stale === "cursor") pending.view.dispatch({ selection: EditorSelection.cursor(30) });
      const original = pending.requests[0]!.region;
      finish({ status: "ok", region: stale === "unchanged" ? original : original.replace("fetchUser(2)", "getUser(2)"), latencyMs: 1, speculation: result });
      await sleep(10);
      assert.equal(observed.length, 1, `${stale} reply must not change status`);
      assert.equal(edits.currentEditSuggestion(pending.view.state), null);
    } finally { pending.view.destroy(); }
  }
});

test("after a pause in editing, one request carries the region, the cursor and the recent edit; Tab applies it as one undo step", async () => {
  // The user renamed the first call; the model finishes the rename below and drops the log line.
  const { view, requests } = setup(DOC, 15, (request) => ({
    status: "ok",
    region: request.region.replaceAll("fetchUser", "getUser").replace("log(a);\n", ""),
    latencyMs: 5,
  }));
  try {
    deleteBackward(view, 5);
    type(view, "get");
    assert.equal(requests.length, 0);
    await sleep(140);
    assert.equal(requests.length, 1, "one request after the pause");
    const request = requests[0]!;
    assert.equal(request.region, "const a = getUser(1);\nconst b = fetchUser(2);\nconst c = fetchUser(3);\nlog(a);\n");
    assert.equal(request.cursor, 13);
    assert.deepEqual(request.recentEdits, [{ before: "const a = fetchUser(1);", after: "const a = getUser(1);" }], "typing on one line is one edit");
    const suggestion = edits.currentEditSuggestion(view.state);
    assert.ok(suggestion, "the suggestion is shown");
    assert.equal(view.dom.querySelectorAll(".cm-edit-suggestion-removed").length, 3, "three removed lines struck through");
    const added = [...view.dom.querySelectorAll(".cm-edit-suggestion-added-line")].map((node) => node.textContent);
    assert.deepEqual(added, ["+ const b = getUser(2);", "+ const c = getUser(3);"]);
    assert.ok(view.dom.querySelector(".cm-edit-suggestion-label"), "the Tab label is shown");
    assert.equal(view.dom.querySelector(".cm-ghost-live")?.textContent !== undefined, true);
    const tab = key(view, "Tab", 9);
    assert.equal(tab.defaultPrevented, true);
    assert.equal(view.state.doc.toString(), "const a = getUser(1);\nconst b = getUser(2);\nconst c = getUser(3);\n");
    assert.equal(edits.currentEditSuggestion(view.state), null);
    assert.equal(view.state.doc.lineAt(view.state.selection.main.head).number, 3, "the cursor is at the last changed line");
    undo(view);
    assert.equal(view.state.doc.toString(), "const a = getUser(1);\nconst b = fetchUser(2);\nconst c = fetchUser(3);\nlog(a);\n", "one undo restores the region");
  } finally {
    view.destroy();
  }
});

test("Escape and further typing dismiss the suggestion; a result for an older document is dropped", async () => {
  let release: (value: EditResponse) => void = () => undefined;
  const { view, requests } = setup(DOC, 10, (request) => ({ status: "ok", region: request.region.replace("fetchUser(2)", "getUser(2)"), latencyMs: 1 }));
  try {
    type(view, "x");
    await sleep(140);
    assert.ok(edits.currentEditSuggestion(view.state));
    key(view, "Escape", 27);
    assert.equal(edits.currentEditSuggestion(view.state), null, "Escape dismisses");
    type(view, "y");
    await sleep(1_600); // at most one edit request per 1.5 s
    assert.ok(edits.currentEditSuggestion(view.state));
    type(view, "z");
    assert.equal(edits.currentEditSuggestion(view.state), null, "typing dismisses");
    assert.ok(requests.length >= 2);
  } finally {
    view.destroy();
  }

  const slow = setup(DOC, 10, () => new Promise<EditResponse>((resolve) => (release = resolve)));
  try {
    type(slow.view, "x");
    await sleep(140);
    assert.equal(slow.requests.length, 1);
    slow.view.dispatch({ changes: { from: 0, insert: "// moved\n" } });
    release({ status: "ok", region: "anything\n", latencyMs: 1 });
    await sleep(10);
    assert.equal(edits.currentEditSuggestion(slow.view.state), null, "a stale result is not shown");
  } finally {
    slow.view.destroy();
  }
});

test("a completion shown at the cursor wins over an edit suggestion; Tab accepts the completion", async () => {
  const { view, requests } = setup(DOC, 10, (request) => ({ status: "ok", region: `${request.region}extra();\n`, latencyMs: 1 }), () => ({
    status: "ok",
    text: "Z",
    latencyMs: 1,
  }));
  try {
    type(view, "x");
    await sleep(160);
    assert.equal(ghost.currentGhost(view.state).suggestion?.text, "Z");
    assert.equal(requests.length, 0, "no edit request while ghost text is shown");
    assert.equal(edits.currentEditSuggestion(view.state), null);
    key(view, "Tab", 9);
    assert.ok(view.state.doc.toString().startsWith("const a = xZ"));
  } finally {
    view.destroy();
  }
});

test("Edit suggestions is an off-by-default file editor setting", async () => {
  const { normalizeFileEditorSettings, DEFAULT_FILE_EDITOR_SETTINGS } = await import("../src/lib/fileEditorSettings.js");
  assert.equal(DEFAULT_FILE_EDITOR_SETTINGS.editSuggestions, false);
  assert.equal(normalizeFileEditorSettings({ editSuggestions: true }).editSuggestions, true);
  assert.equal(normalizeFileEditorSettings({ editSuggestions: "yes", aiCompletions: true }).editSuggestions, false);
});

test("no edit request while a completion request is in flight; it follows once the completion is done", async () => {
  let finishCompletion: (value: GhostResponse) => void = () => undefined;
  const { view, requests } = setup(DOC, 10, (request) => ({ status: "ok", region: request.region.replace("fetchUser(2)", "getUser(2)"), latencyMs: 1 }), () =>
    new Promise<GhostResponse>((resolve) => (finishCompletion = resolve)),
  );
  try {
    type(view, "x");
    await sleep(80); // the edit timer (60 ms) found the completion running and waits (30 ms steps, 3 times)
    assert.equal(requests.length, 0, "the completion request is still running");
    finishCompletion({ status: "none" });
    await sleep(80);
    assert.equal(requests.length, 1, "sent after the completion finished");
  } finally {
    view.destroy();
  }
  // A completion that never finishes: after 3 waits this pause sends nothing.
  const stuck = setup(DOC, 10, () => ({ status: "none" }), () => new Promise<GhostResponse>(() => undefined));
  try {
    type(stuck.view, "x");
    await sleep(400);
    assert.equal(stuck.requests.length, 0);
  } finally {
    stuck.view.destroy();
  }
});

test("typing or moving the cursor cancels an edit request in flight; one request per 1.5 s", async () => {
  const { view, requests, cancelled } = setup(DOC, 10, () => new Promise<EditResponse>(() => undefined));
  try {
    type(view, "x");
    await sleep(120);
    assert.equal(requests.length, 1);
    type(view, "y");
    assert.equal(cancelled.length, 1, "typing cancelled the running edit request");
    await sleep(120);
    assert.equal(requests.length, 1, "the next request waits for the rate limit");
    view.dispatch({ selection: EditorSelection.cursor(0) });
    await sleep(1_500);
    assert.equal(requests.length, 1, "a cursor move cleared the pending request");
    view.dispatch({ selection: EditorSelection.cursor(12) });
    type(view, "z");
    await sleep(120);
    assert.equal(requests.length, 2, "after 1.5 s the next pause sends again");
    view.dispatch({ selection: EditorSelection.cursor(0) });
    assert.equal(cancelled.length, 2, "moving the cursor cancelled it");
  } finally {
    view.destroy();
  }
});
