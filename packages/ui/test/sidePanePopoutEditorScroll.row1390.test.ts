import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { moveSidePaneHost } from "../src/app-shell/sidePanePopoutMove.row1390.js";

// specs/side-pane-popout-v153-row-1390.md, "Scroll offsets across a move": a moved file editor is
// told its new window (EditorView.setRoot), and its scroll offset is held through the settling window
// in which its own measuring re-anchored it on real Electron (end of a 220-line file: 3400 became
// 3284 about 200 ms after the move), unless the user scrolls, clicks or types first.
// CodeMirror's measuring checks `instanceof Window`, which the shared DOM globals do not define.
(globalThis as { Window?: unknown }).Window ??= testDom.window.Window;

function scrollBox(element: HTMLElement, scrollHeight: number, clientHeight: number) {
  Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => scrollHeight });
  Object.defineProperty(element, "clientHeight", { configurable: true, get: () => clientHeight });
}

function editorIn(document: Document) {
  const host = document.createElement("div");
  document.body.append(host);
  const view = new EditorView({
    state: EditorState.create({ doc: Array.from({ length: 220 }, (_, i) => `line ${i}`).join("\n") }),
    parent: host,
  });
  const roots: Document[] = [];
  const setRoot = view.setRoot.bind(view);
  view.setRoot = (root) => {
    roots.push(root as Document);
    setRoot(root);
  };
  return { host, view, roots };
}

test("a moved editor is re-rooted and its scroll offset is held against re-anchoring, both ways", async () => {
  const source = testDom.window.document;
  const { host, view, roots } = editorIn(source);
  scrollBox(view.scrollDOM, 4012, 554);
  view.scrollDOM.scrollTop = 3453;
  const childWindow = new JSDOM("<!doctype html><html><body><div id=slot></div></body></html>").window;
  const child = childWindow.document;
  const frames = childWindow as unknown as { requestAnimationFrame: (cb: () => void) => unknown; cancelAnimationFrame: (id: unknown) => void };
  frames.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  frames.cancelAnimationFrame = (id) => clearTimeout(id as ReturnType<typeof setTimeout>);
  try {
    moveSidePaneHost(host, child.getElementById("slot")!);
    assert.deepEqual(roots, [child], "the editor learns its new window");
    // The child is taller: the recorded offset is limited to the end of the content.
    scrollBox(view.scrollDOM, 4012, 612);
    await delay(20);
    assert.equal(view.scrollDOM.scrollTop, 3400, "held at the end the main window showed");
    view.scrollDOM.scrollTop = 3284; // the editor's own re-anchoring in its first frames
    await delay(200);
    assert.equal(view.scrollDOM.scrollTop, 3400, "re-anchoring in the settling window is undone");
    // A user scroll in the child wins at once.
    child.dispatchEvent(new childWindow.WheelEvent("wheel", { bubbles: true }));
    view.scrollDOM.scrollTop = 1000;
    await delay(450);
    assert.equal(view.scrollDOM.scrollTop, 1000, "after user input the offset is the user's");

    const back = source.createElement("div");
    source.body.append(back);
    moveSidePaneHost(host, back);
    assert.deepEqual(roots, [child, source], "and again when it docks back");
    await delay(20);
    assert.equal(view.scrollDOM.scrollTop, 1000, "docking keeps the child's offset");
    assert.equal(view.state.doc.lines, 220, "the editor content is untouched");
  } finally {
    view.destroy();
    host.remove();
    childWindow.close();
  }
});
