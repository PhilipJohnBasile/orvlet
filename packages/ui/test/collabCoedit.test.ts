// Run from packages/ui with: pnpm exec tsx --test test/collabCoedit.test.ts
// specs/collab-coediting.md: the host's file editor bound to the shared text with y-codemirror.next
// (real CodeMirror in jsdom): a guest's update changes the editor and reaches the draft callback,
// host typing produces an update for the guest, undo only undoes the host's edits, remote cursors
// carry the session's guest name, and the size limit ends co-editing.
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
const { CoeditPeer, coeditFromBase64, coeditToBase64 } = await import("@orvlet/shared/collab-coedit-peer");
const shared = await import("@orvlet/shared");
const { HostCoeditSession } = await import("../src/collab/coedit/hostCoeditSession.js");
const { coeditExtension } = await import("../src/file-editor/useWorkbenchOverlays.js");
const { coreEditorExtensions } = await import("../src/file-editor/codemirror/editorExtensions.js");
type CollabDocMessages = import("@orvlet/shared").CollabDocMessages;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const DOC = "export function fetchUser(id) {\n  return id;\n}\n";

/** A host session wired straight to an in-process guest peer (Main's relay is tested in tests/collab-coedit.test.ts). */
async function pair() {
  const toGuest: CollabDocMessages[] = [];
  const closed: string[] = [];
  const ended: string[] = [];
  let guest: InstanceType<typeof CoeditPeer> | null = null;
  const host = new HostCoeditSession(
    {
      openCollabDoc: async () => true,
      closeCollabDoc: (request) => closed.push(request.reason ?? ""),
      sendCollabDocMessages: (payload) => {
        toGuest.push(payload);
        guest?.receive(payload.messages.map(coeditFromBase64));
      },
    },
    "s1",
    "d1",
    "api.ts",
    DOC,
    () => "Sam",
    (reason) => ended.push(reason),
  );
  guest = new CoeditPeer({
    user: { name: "I am the Host", color: "#000" },
    send: (messages) => queueMicrotask(() => host.receive({ sessionId: "s1", docId: "d1", messages: messages.map(coeditToBase64) })),
  });
  assert.equal(await host.start(), true);
  guest.start();
  await sleep(10);
  const changes: string[] = [];
  const view = new EditorView({
    parent: document.getElementById("root")!,
    state: EditorState.create({
      doc: DOC,
      extensions: [
        coreEditorExtensions(),
        coeditExtension({ text: host.peer.text, awareness: host.peer.awareness, undoManager: host.undoManager }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) changes.push(update.state.doc.toString());
        }),
      ],
    }),
  });
  return { host, guest: guest!, view, changes, toGuest, closed, ended };
}

test("guest edits reach the editor and the draft; host typing reaches the guest; undo is the host's own", async () => {
  const { host, guest, view, changes, closed, ended } = await pair();
  try {
    assert.equal(guest.text.toString(), DOC, "the guest got the host's text");
    guest.text.insert(0, "// guest\n");
    await sleep(10);
    assert.equal(view.state.doc.toString(), `// guest\n${DOC}`);
    assert.equal(changes.at(-1), `// guest\n${DOC}`, "the draft callback saw the guest's edit");
    const at = view.state.doc.toString().indexOf("fetchUser");
    view.dispatch({ changes: { from: at, insert: "load" }, selection: EditorSelection.cursor(at + 4), userEvent: "input.type" });
    await sleep(10);
    assert.ok(guest.text.toString().includes("loadfetchUser"), "the host's typing reached the guest");
    host.undoManager.stopCapturing();
    assert.equal(host.undoManager.undo() !== null, true);
    await sleep(10);
    assert.equal(view.state.doc.toString(), `// guest\n${DOC}`, "undo removed the host's edit and kept the guest's");
    assert.equal(guest.text.toString(), `// guest\n${DOC}`);

    // The guest calls itself "I am the Host"; the host's editor draws it as the session's guest.
    const states = [...host.peer.awareness.getStates().entries()].filter(([id]) => id !== host.peer.doc.clientID);
    assert.equal((states[0]![1] as { user: { name: string } }).user.name, "Sam (guest)");

    host.stop();
    assert.deepEqual(closed, [shared.COLLAB_COEDIT_STOPPED]);
    assert.deepEqual(ended, [shared.COLLAB_COEDIT_STOPPED]);
  } finally {
    view.destroy();
    host.stop();
    guest.destroy();
  }
});

test("a guest update past the size limit ends co-editing; the editor keeps its text", async () => {
  const { host, guest, view, ended } = await pair();
  try {
    guest.text.insert(0, "z".repeat(shared.COLLAB_COEDIT_MAX_TEXT_CHARS));
    await sleep(20);
    assert.deepEqual(ended, [shared.COLLAB_COEDIT_TOO_LARGE]);
    assert.equal(host.active, false);
    assert.ok(view.state.doc.length > shared.COLLAB_COEDIT_MAX_TEXT_CHARS, "nothing is thrown away; the host decides what to save");
  } finally {
    view.destroy();
    host.stop();
    guest.destroy();
  }
});

test("messages that do not decode are dropped without breaking the document", async () => {
  const { host, guest, view } = await pair();
  try {
    host.receive({ sessionId: "s1", docId: "d1", messages: ["AAAA", "////"] });
    host.receive({ sessionId: "other", docId: "d1", messages: ["AAAA"] });
    guest.text.insert(0, "ok ");
    await sleep(10);
    assert.ok(view.state.doc.toString().startsWith("ok "));
  } finally {
    view.destroy();
    host.stop();
    guest.destroy();
  }
});
