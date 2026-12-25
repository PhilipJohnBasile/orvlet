// Row 3139: a pasted pull request URL becomes a dashed chip at once and settles when this draft's
// title fetch ends; an unavailable title leaves it dashed. The dashed state survives editor-state
// JSON (cut/paste and stash), and the chip still copies out as a Markdown link.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { registerHooks } from "node:module";
registerHooks({ load(url, context, nextLoad) {
  if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
  return nextLoad(url, context);
} });

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "Node", "Text", "HTMLElement", "Element", "MutationObserver", "getSelection", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "KeyboardEvent", "MouseEvent", "Event", "InputEvent", "CompositionEvent", "Range", "NodeFilter"]) {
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
const { PromptMentionNode, PROMPT_MENTION_PENDING_CLASS_NAME } = await import("../src/mentions/nodes/PromptMentionNode.js");
const { EditorApiPlugin } = await import("../src/LexicalChatInput.js");

let editor: import("lexical").LexicalEditor;
const api = { current: null } as import("react").MutableRefObject<LexicalChatInputHandle | null>;
function Capture() {
  [editor] = useLexicalComposerContext();
  return null;
}
function Harness() {
  return <LexicalComposer initialConfig={{ namespace: "pending-chip", nodes: [PromptMentionNode], onError(error) { throw error; } }}>
    <PlainTextPlugin contentEditable={<ContentEditable aria-label="Prompt" />} ErrorBoundary={({ children }) => <>{children}</>} />
    <EditorApiPlugin editorApiRef={api} citationScope="pending-chip" />
    <Capture />
  </LexicalComposer>;
}

const prUrl = "https://github.com/orvlet/Orvlet/pull/42";
const pendingChip = { id: "pull-request:42", category: "context" as const, label: "#42", value: "42", markdown: `[#42](${prUrl})`, pending: true };

async function mount() {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(<Harness />); });
  return { container, root };
}
const chipDom = (container: HTMLElement) => container.querySelector(`[data-mention-id="${pendingChip.id}"]`);

test("the pasted PR chip shows a dashed outline while its title is pending", async () => {
  const { container, root } = await mount();
  await act(async () => { api.current!.insertMention(pendingChip); });
  const chip = chipDom(container)!;
  assert.equal(chip.getAttribute("data-mention-pending"), "true", "the pending chip marks its DOM");
  assert.ok(chip.className.includes(PROMPT_MENTION_PENDING_CLASS_NAME.split(" ")[0]), "the pending chip carries the dashed style");
  assert.equal(chip.textContent, "#42");
  await act(async () => { root.unmount(); });
});

test("settleMention replaces the dashed chip with the fetched title", async () => {
  const { container, root } = await mount();
  await act(async () => { api.current!.insertMention(pendingChip); });
  await act(async () => { api.current!.settleMention(pendingChip.id, { label: "#42 Fix the chip", markdown: `[#42 Fix the chip](${prUrl})`, settled: true }); });
  const chip = chipDom(container)!;
  assert.equal(chip.getAttribute("data-mention-pending"), null, "the settled chip drops the pending marker");
  assert.ok(!chip.className.includes(PROMPT_MENTION_PENDING_CLASS_NAME.split(" ")[0]), "the settled chip drops the dashed style");
  assert.equal(chip.textContent, "#42 Fix the chip");
  assert.equal(api.current!.getMarkdown(), `[#42 Fix the chip](${prUrl}) `, "the draft sends the settled Markdown link");
  await act(async () => { root.unmount(); });
});

test("an unavailable title keeps the chip dashed with the bare number", async () => {
  const { container, root } = await mount();
  await act(async () => { api.current!.insertMention(pendingChip); });
  // The fetch answered nothing: the settlement updates the payload but is not "settled".
  await act(async () => { api.current!.settleMention(pendingChip.id, { label: "#42", markdown: `[#42](${prUrl})` }); });
  const chip = chipDom(container)!;
  assert.equal(chip.getAttribute("data-mention-pending"), "true", "an unavailable payload stays dashed");
  assert.equal(api.current!.getMarkdown(), `[#42](${prUrl}) `, "the draft still copies out as a Markdown link");
  await act(async () => { root.unmount(); });
});

test("the dashed state survives editor-state JSON (cut/paste and stash)", async () => {
  const { container, root } = await mount();
  await act(async () => { api.current!.insertMention(pendingChip); });
  const json = JSON.stringify(editor.getEditorState().toJSON());
  assert.match(json, /"pending":true/u, "the serialized chip keeps its pending state");
  // A stash restore goes through exactly this JSON; another draft's paste does too.
  await act(async () => { api.current!.setText(""); });
  await act(async () => { api.current!.setEditorStateJson(json); });
  const chip = chipDom(container)!;
  assert.equal(chip.getAttribute("data-mention-pending"), "true", "the restored chip is still dashed");
  assert.equal(api.current!.getMarkdown(), `[#42](${prUrl}) `, "the restored chip copies out as a Markdown link");
  // And it settles in its new draft when the re-fetch ends.
  await act(async () => { api.current!.settleMention(pendingChip.id, { label: "#42 Fix the chip", markdown: `[#42 Fix the chip](${prUrl})`, settled: true }); });
  assert.equal(chipDom(container)!.getAttribute("data-mention-pending"), null, "the restored chip settles like any other");
  await act(async () => { root.unmount(); });
});
