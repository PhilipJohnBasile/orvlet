// Prompt-history search with fuzzy highlights, preview, scope menu and jump to chat (row 2062) in the
// real composer plugin under jsdom, and the saved-history reader that carries chat and time. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/promptHistorySearchPlugin.row2062.test.tsx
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
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Node", "KeyboardEvent", "MouseEvent", "Event", "FocusEvent", "MutationObserver", "Element", "Text", "InputEvent", "CustomEvent", "getSelection", "DOMParser", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "IS_REACT_ACT_ENVIRONMENT", "getComputedStyle", "Selection", "Range"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
const { createRoot } = await import("react-dom/client");
const { LexicalComposer } = await import("@lexical/react/LexicalComposer");
const { PlainTextPlugin } = await import("@lexical/react/LexicalPlainTextPlugin");
const { ContentEditable } = await import("@lexical/react/LexicalContentEditable");
const { PromptHistorySearchPlugin } = await import("../src/prompt-editor/ComposerV508Plugins.js");
const { rankPromptHistory } = await import("../src/lib/promptHistorySearch.js");
const storage = await import("../src/lib/promptHistoryStorage.js");

const HITS = [
  { text: "fix the flaky login test", workspacePath: "/p/a", taskId: "t1", sentAt: Date.UTC(2026, 9, 20, 12, 0), source: "saved" as const },
  { text: "write release notes", workspacePath: "/p/a", taskId: "t2", source: "saved" as const },
  { text: "fix billing rounding", workspacePath: "/p/b", taskId: "t3", sentAt: Date.UTC(2026, 9, 21, 9, 0), source: "saved" as const },
];
const opened: string[] = [];

async function mount() {
  const extensions = {
    bindings: { composerClearDraft: [], composerSearchPromptHistory: ["Ctrl+r"], composerPastePlainText: [] },
    searchPromptHistoryHits: (query: string, scope: Parameters<typeof rankPromptHistory>[2]) =>
      rankPromptHistory(HITS, query, scope, { workspacePath: "/p/a", taskId: "t1", projectWorkspacePaths: new Set(["/p/a"]) }),
    describePromptHistoryHit: (hit: { taskId?: string; workspacePath: string }) => ({ chat: hit.taskId === "t1" ? "Login tests" : undefined, workspace: hit.workspacePath.split("/").at(-1)! }),
    openPromptHistoryChat: (hit: { taskId?: string }) => (hit.taskId ? (opened.push(hit.taskId), true) : false),
  };
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  act(() => {
    createRoot(container).render(
      createElement(
        LexicalComposer,
        { initialConfig: { namespace: "t", onError: (error: Error) => { throw error; } } },
        createElement(PlainTextPlugin, {
          contentEditable: createElement(ContentEditable),
          placeholder: null,
          ErrorBoundary: ({ children }: { children: unknown }) => createElement("div", null, children as never),
        } as never),
        createElement(PromptHistorySearchPlugin, { extensions }),
      ),
    );
  });
  const editable = container.querySelector<HTMLElement>("[contenteditable]")!;
  await act(async () => {
    editable.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "r", ctrlKey: true, bubbles: true, cancelable: true }));
  });
  const input = container.querySelector<HTMLInputElement>("[data-testid='composer-history-search'] input")!;
  assert.ok(input);
  const press = (init: KeyboardEventInit) =>
    act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    });
  const type = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  const options = () => [...container.querySelectorAll("[role='option']")];
  return { container, editable, press, type, options };
}

test("a fuzzy query ranks matches and marks the matching characters", async () => {
  const view = await mount();
  assert.equal(view.options().length, 3, "everywhere by default, nothing filtered");
  await view.type("fxlt");
  const options = view.options();
  assert.equal(options.length, 1);
  assert.equal(options[0]!.textContent, "fix the flaky login test");
  assert.deepEqual([...options[0]!.querySelectorAll("mark")].map((mark) => mark.textContent).join(""), "fxlt");
});

test("Tab opens a preview with the full text, chat, workspace and time", async () => {
  const view = await mount();
  await view.type("flaky");
  assert.equal(view.container.querySelector("[data-testid='composer-history-preview']"), null);
  await view.press({ key: "Tab" });
  const preview = view.container.querySelector("[data-testid='composer-history-preview']")!;
  assert.ok(preview);
  assert.match(preview.textContent ?? "", /fix the flaky login test/);
  assert.match(preview.textContent ?? "", /Login tests/);
  assert.match(preview.textContent ?? "", /a/);
  assert.match(preview.textContent ?? "", /Oct 20, 2026/);
  await view.press({ key: "Tab" });
  assert.equal(view.container.querySelector("[data-testid='composer-history-preview']"), null, "Tab closes it again");
});

test("the scope menu switches This chat, Workspace, Project and Everywhere", async () => {
  const view = await mount();
  const scopeButtons = () => [...view.container.querySelectorAll<HTMLButtonElement>("[data-testid='composer-history-scopes'] button")];
  assert.deepEqual(scopeButtons().map((button) => button.textContent), ["This chat", "Workspace", "Project", "Everywhere"]);
  await act(async () => scopeButtons()[0]!.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true })));
  assert.deepEqual(view.options().map((option) => option.textContent), ["fix the flaky login test"]);
  await view.press({ key: "ArrowRight", altKey: true });
  assert.deepEqual(view.options().map((option) => option.textContent), ["fix the flaky login test", "write release notes"], "Workspace");
  await view.press({ key: "ArrowRight", altKey: true });
  await view.press({ key: "ArrowRight", altKey: true });
  assert.equal(view.options().length, 3, "Everywhere");
  assert.equal(scopeButtons().filter((button) => button.getAttribute("aria-pressed") === "true").length, 1);
});

test("Shift+Enter opens the source chat instead of inserting the prompt", async () => {
  opened.length = 0;
  const view = await mount();
  await view.type("billing");
  await view.press({ key: "Enter", shiftKey: true });
  assert.deepEqual(opened, ["t3"]);
  assert.equal(view.editable.textContent, "");
  assert.equal(view.container.querySelector("[data-testid='composer-history-search']"), null);
});

test("saved history keeps the chat and the send time and lists every workspace", () => {
  const values = new Map<string, string>();
  const fake = {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  values.set("orvlet-chat-prompt-history:/p/old", JSON.stringify(["legacy prompt", { t: "tagged", s: "t9" }]));
  storage.persistPromptHistoryEntries("/p/new", ["first", "second"], fake, "t5");
  const hits = storage.listSavedPromptHistoryHits("/p/new", fake);
  assert.deepEqual(hits.map((hit) => [hit.workspacePath, hit.text, hit.taskId ?? null]), [
    ["/p/new", "second", "t5"],
    ["/p/new", "first", "t5"],
    ["/p/old", "tagged", "t9"],
    ["/p/old", "legacy prompt", null],
  ]);
  assert.ok(hits[0]!.sentAt && hits[0]!.sentAt > 0, "new entries carry their time");
  assert.equal(hits[3]!.sentAt, undefined, "entries saved before times were kept have none");
  // Re-saving keeps an entry's task and time.
  const firstTime = hits[1]!.sentAt;
  storage.persistPromptHistoryEntries("/p/new", ["first", "second", "third"], fake, "t6");
  const again = storage.listSavedPromptHistoryHits("/p/new", fake);
  assert.equal(again.find((hit) => hit.text === "first")!.taskId, "t5");
  assert.equal(again.find((hit) => hit.text === "first")!.sentAt, firstTime);
});
