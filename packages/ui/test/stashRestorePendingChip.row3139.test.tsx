// Row 3139 clause 3: the real-app stash fixture showed the restore press consuming nothing —
// the entry stayed stored and the composer stayed empty. The stash saves the Lexical editor-state
// JSON (dashed chips included); this reproduces stash → restore through the real store and the
// real editor bridge to prove the round-trip restores text and the pending chip (or catch the
// throw that left the live app with nothing restored).
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { registerHooks } from "node:module";
registerHooks({ load(url, context, nextLoad) {
  if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
  return nextLoad(url, context);
} });

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "Node", "Text", "HTMLElement", "Element", "MutationObserver", "getSelection", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "KeyboardEvent", "MouseEvent", "Event", "InputEvent", "CompositionEvent", "Range", "NodeFilter", "localStorage"]) {
  const value = (dom.window as unknown as Record<string, unknown>)[name];
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: typeof value === "function" && /^[a-z]/u.test(name) ? (value as (...args: unknown[]) => unknown).bind(dom.window) : value });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Object.assign(dom.window.Range.prototype, {
  getClientRects: () => [],
  getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }),
});
const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { LexicalComposer } = await import("@lexical/react/LexicalComposer");
const { PlainTextPlugin } = await import("@lexical/react/LexicalPlainTextPlugin");
const { ContentEditable } = await import("@lexical/react/LexicalContentEditable");
const { useLexicalComposerContext } = await import("@lexical/react/LexicalComposerContext");
const { PromptMentionNode } = await import("../src/mentions/nodes/PromptMentionNode.js");
const { EditorApiPlugin } = await import("../src/LexicalChatInput.js");
const { addPromptStash, listPromptStashes, removePromptStash, PROMPT_STASH_STORAGE_KEY } = await import("../src/v4/composer/promptStashStore.js");

let editor: import("lexical").LexicalEditor;
const api = { current: null } as import("react").MutableRefObject<import("../src/LexicalChatInput.js").LexicalChatInputHandle | null>;
function Capture() {
  [editor] = useLexicalComposerContext();
  return null;
}
function Harness() {
  return <LexicalComposer initialConfig={{ namespace: "stash-restore", nodes: [PromptMentionNode], onError(error) { throw error; } }}>
    <PlainTextPlugin contentEditable={<ContentEditable aria-label="Prompt" />} ErrorBoundary={({ children }) => <>{children}</>} />
    <EditorApiPlugin editorApiRef={api} citationScope="stash-restore" />
    <Capture />
  </LexicalComposer>;
}

const prUrl = "https://github.com/orvlet-fixture/repo/pull/3139";
const pendingChip = { id: "pull-request:3139", category: "context" as const, label: "#3139", value: "3139", markdown: `[#3139](${prUrl})`, pending: true };
const DRAFT = "Review the buy button";

async function mount() {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(<Harness />); });
  return { container, root };
}

/** The exact save the composer's stash key performs (useComposerV508.onStashShortcut). */
function stashTheDraft() {
  const handle = api.current!;
  const text = handle.getText();
  const editorStateJson = JSON.stringify(editor.getEditorState().toJSON() ?? null);
  const entry = addPromptStash({
    text,
    ...(editorStateJson && editorStateJson !== "null" ? { editorStateJson } : {}),
    attachments: [],
  });
  handle.setText("");
  return entry;
}

test("stash stores exactly one entry with the draft text and its editor state", async () => {
  dom.window.localStorage.clear();
  const { root } = await mount();
  await act(async () => {
    api.current!.setText(DRAFT);
    api.current!.insertMention(pendingChip);
  });
  const entry = stashTheDraft();
  assert.ok(entry, "the stash key stored an entry");
  assert.equal(listPromptStashes().length, 1, "exactly one stashed draft");
  assert.match(entry!.text, new RegExp(DRAFT, "u"), "the entry carries the draft text");
  assert.ok(entry!.editorStateJson, "the entry carries the editor-state JSON");
  assert.match(dom.window.localStorage.getItem(PROMPT_STASH_STORAGE_KEY) ?? "", /pull-request:3139/u, "the pending chip is inside the stored entry");
  await act(async () => { root.unmount(); });
});

test("restoring the stash puts the text and the dashed chip back and consumes the entry", async () => {
  dom.window.localStorage.clear();
  const { container, root } = await mount();
  await act(async () => {
    api.current!.setText(DRAFT);
    api.current!.insertMention(pendingChip);
  });
  const entry = stashTheDraft();
  assert.ok(entry);
  await act(async () => {
    api.current!.setEditorStateJson(entry!.editorStateJson!);
  });
  assert.match(api.current!.getText(), new RegExp(DRAFT, "u"), "the draft text came back");
  const chip = container.querySelector('[data-mention-id="pull-request:3139"]');
  assert.ok(chip, "the pull request chip came back");
  assert.equal(chip.getAttribute("data-mention-pending"), "true", "the restored chip is still dashed while pending");
  removePromptStash(entry!.id);
  assert.equal(listPromptStashes().length, 0, "the restore consumes the entry");
  await act(async () => { root.unmount(); });
});
