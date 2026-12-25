// Row 1752 (specs/pull-request-watch.md, "Fix in Checks"): the real composer hook of a task accepts
// the failing-checks draft for its own session and appends it to the editor unsent; another task's
// composer ignores it.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const DOM_GLOBALS = [
  "window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "Text", "KeyboardEvent",
  "InputEvent", "MutationObserver", "getSelection", "CustomEvent", "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame",
  "cancelAnimationFrame", "localStorage", "getComputedStyle", "DOMParser", "Event",
] as const;

async function withDom<T>(run: (dom: JSDOM) => Promise<T>): Promise<T> {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const window = dom.window as unknown as Record<string, unknown>;
  for (const name of DOM_GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : name === "getSelection"
            ? dom.window.getSelection.bind(dom.window)
            : name === "getComputedStyle"
              ? dom.window.getComputedStyle.bind(dom.window)
              : window[name],
    });
  }
  try {
    return await run(dom);
  } finally {
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}


test("row 1752: the task's composer appends the Fix in Checks draft as written and sends nothing", async () => {
  await withDom(async () => {
    const { createRoot } = await import("react-dom/client");
    const { LexicalComposer } = await import("@lexical/react/LexicalComposer");
    const { PlainTextPlugin } = await import("@lexical/react/LexicalPlainTextPlugin");
    const { ContentEditable } = await import("@lexical/react/LexicalContentEditable");
    const { LexicalErrorBoundary } = await import("@lexical/react/LexicalErrorBoundary");
    const { useLexicalComposerContext } = await import("@lexical/react/LexicalComposerContext");
    const { useComposerV508 } = await import("../src/v4/composer/useComposerV508.ts");
    const { sendTextToTaskComposer } = await import("../src/git-action-menu/fixChecksToComposer.ts");
    const lexical = await import("lexical");
    let editor: import("lexical").LexicalEditor | null = null;
    function TaskComposer({ scopeId }: { scopeId: string }) {
      const [current] = useLexicalComposerContext();
      editor = current;
      const inputApiRef = { current: {
        getLexicalEditor: () => current,
        getText: () => current.getEditorState().read(() => lexical.$getRoot().getTextContent()),
        focus: () => {},
      } } as never;
      useComposerV508({
        workspacePath: "/projects/hello",
        workspaceKey: "/projects/hello",
        scopeId,
        inputApiRef,
        attachmentsApi: { detachReadyAttachments: () => [], reattachAttachments: () => {} } as never,
        bindings: {} as never,
        historySaved: false,
      });
      return null;
    }
    const root = createRoot(document.getElementById("root")!);
    await act(async () =>
      root.render(
        createElement(
          LexicalComposer,
          { initialConfig: { namespace: "ChatInput", onError: (error: Error) => { throw error; } } },
          createElement(PlainTextPlugin, {
            contentEditable: createElement(ContentEditable, { "data-testid": "composer" }),
            ErrorBoundary: LexicalErrorBoundary,
          }),
          createElement(TaskComposer, { scopeId: "task-1" }),
        ),
      ),
    );
    const text = () => editor!.getEditorState().read(() => lexical.$getRoot().getTextContent());
    try {
      await act(async () => {
        editor!.update(() => {
          const paragraph = lexical.$createParagraphNode().append(lexical.$createTextNode("My own note"));
          lexical.$getRoot().clear().append(paragraph);
        });
      });
      const draft = "Fix the failing checks on pull request #42.\n\nFailing checks:\n- CI / unit: 3 tests failed";
      let target: string | null = null;
      await act(async () => {
        target = sendTextToTaskComposer({ workspacePath: "/projects/hello", taskId: "task-1", text: draft });
      });
      assert.equal(target, "composer");
      assert.equal(text(), `My own note\n\n${draft}`);
      // Another task's composer does not take it; it goes to the new-task draft instead.
      let other: string | null = null;
      await act(async () => {
        other = sendTextToTaskComposer({ workspacePath: "/projects/hello", taskId: "task-2", text: "other" });
      });
      assert.equal(other, "draft");
      assert.equal(text(), `My own note\n\n${draft}`);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
