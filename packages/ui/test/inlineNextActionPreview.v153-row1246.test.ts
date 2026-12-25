import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://localhost",
  pretendToBeVisual: true,
});
for (const name of [
  "window",
  "Window",
  "document",
  "navigator",
  "Node",
  "Text",
  "HTMLElement",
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
]) {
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
(dom.window.Range.prototype as unknown as Record<string, unknown>).getClientRects = () => [];
(dom.window.Range.prototype as unknown as Record<string, unknown>).getBoundingClientRect = () => ({
  left: 0,
  right: 0,
  top: 0,
  bottom: 0,
  width: 0,
  height: 0,
});

const { EditorState } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { inlineNextAction } = await import("../src/file-editor/codemirror/inlineNextAction.js");
const { createInlineNextActionSource } =
  await import("../src/file-editor/inlineNextActionSource.js");
const { useEditFlowStore } = await import("../src/file-editor/editFlowStore.js");

test("a build prediction shows its multiline preview as inert text", () => {
  const key = "row1246:workspace";
  useEditFlowStore.setState({ workspaces: {} });
  const store = useEditFlowStore.getState();
  for (const path of ["/project/a.ts", "/project/b.ts"])
    store.record(key, {
      path,
      relativePath: path.split("/").at(-1)!,
      previous: "old",
      saved: "saved",
    });
  const revision = store.begin(key, "row1246-preview", false)!;
  const preview = "pnpm test --filter editor\n<script>do-not-run()</script>";
  store.finish(key, {
    revision,
    requestId: "row1246-preview",
    status: "ready",
    intent: "Verify the renamed function",
    steps: [{ title: "Run the editor tests", kind: "build", preview }],
  });
  const source = createInlineNextActionSource({
    workspaceKey: key,
    workspacePath: "/project",
    workspaceIdentity: key,
    path: "/project/a.ts",
    service: { checkEditFlowPaths: async () => ({ accepted: [], refused: [] }) },
    onOpenFile: () => assert.fail("This prediction has no file to open"),
  });
  const view = new EditorView({
    parent: document.getElementById("root")!,
    state: EditorState.create({ doc: "saved", extensions: [inlineNextAction(source)] }),
  });
  try {
    assert.match(view.dom.textContent ?? "", /Build preview/u);
    assert.equal(view.dom.querySelector("pre")?.textContent, preview);
    assert.equal(view.dom.querySelector("script"), null);
    assert.equal(view.dom.querySelector("button")?.textContent, "Dismiss");
  } finally {
    view.destroy();
  }
});
