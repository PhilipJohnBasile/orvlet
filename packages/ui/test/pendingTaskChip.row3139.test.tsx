// Row 3139 clause 1: a pasted open-task link becomes a chip at once — solid when this window's task
// cache already knows the title, dashed while a title fetch is pending — and the fetch settles it for
// this draft; an unavailable title leaves it dashed with the "Task" fallback (the pull-request chip's
// degradation, mirrored). The dashed state survives editor-state JSON (cut/paste and stash), and the
// chip still copies out as a Markdown link that carries the shortcut.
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
const { buildTaskLinkMention, parseTaskLinkText, taskLinkChipId } = await import("../src/lib/taskLinkChip.js");

let editor: import("lexical").LexicalEditor;
const api = { current: null } as import("react").MutableRefObject<LexicalChatInputHandle | null>;
function Capture() {
  [editor] = useLexicalComposerContext();
  return null;
}
function Harness() {
  return <LexicalComposer initialConfig={{ namespace: "pending-task-chip", nodes: [PromptMentionNode], onError(error) { throw error; } }}>
    <PlainTextPlugin contentEditable={<ContentEditable aria-label="Prompt" />} ErrorBoundary={({ children }) => <>{children}</>} />
    <EditorApiPlugin editorApiRef={api} citationScope="pending-task-chip" />
    <Capture />
  </LexicalComposer>;
}

const taskLink = "orvlet://shortcuts/open-task?id=task-17";

/** Exactly what onPasteTaskLink inserts on a cache miss: the fallback chip, pending, keyed by the link. */
function pendingTaskChip() {
  return { ...buildTaskLinkMention(taskLink, "Task"), pending: true };
}

async function mount() {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(<Harness />); });
  return { container, root };
}
const chipDom = (container: HTMLElement) => container.querySelector(`[data-mention-id="${taskLinkChipId(taskLink)}"]`);

test("the open-task chip is dashed while its title is pending and settles on the fetched title", async () => {
  const { container, root } = await mount();
  await act(async () => { api.current!.insertMention(pendingTaskChip()); });
  const chip = chipDom(container)!;
  assert.equal(chip.getAttribute("data-mention-pending"), "true", "the cache-miss chip marks its DOM pending");
  assert.ok(chip.className.includes(PROMPT_MENTION_PENDING_CLASS_NAME.split(" ")[0]), "the pending chip carries the dashed style");
  assert.equal(chip.textContent, "Task", "the fallback label shows while the fetch runs");
  // The task-snapshot fetch answered with the title: the draft's chip settles, as onPasteTaskLink does.
  const settled = buildTaskLinkMention(taskLink, "Fix the chip settle");
  await act(async () => { api.current!.settleMention(taskLinkChipId(taskLink), { label: settled.label, markdown: settled.markdown, settled: true }); });
  assert.equal(chip.getAttribute("data-mention-pending"), null, "the settled chip drops the pending marker");
  assert.ok(!chip.className.includes(PROMPT_MENTION_PENDING_CLASS_NAME.split(" ")[0]), "the settled chip drops the dashed style");
  assert.equal(chip.textContent, "Fix the chip settle");
  assert.equal(api.current!.getMarkdown(), `[Fix the chip settle](${taskLink}) `, "the draft sends the settled Markdown link");
  await act(async () => { root.unmount(); });
});

test("an unfetchable title leaves the chip dashed with the Task fallback, link intact", async () => {
  const { container, root } = await mount();
  await act(async () => { api.current!.insertMention(pendingTaskChip()); });
  // No settleMention call arrives: this is what happens when the fetch times out or the task is gone.
  const chip = chipDom(container)!;
  assert.equal(chip.getAttribute("data-mention-pending"), "true", "the chip stays dashed without a title");
  assert.equal(api.current!.getMarkdown(), `[Task](${taskLink}) `, "the chip still copies out as a Markdown link carrying the shortcut");
  await act(async () => { root.unmount(); });
});

test("the dashed task chip survives editor-state JSON (cut/paste and stash) and settles after restore", async () => {
  const { container, root } = await mount();
  await act(async () => { api.current!.insertMention(pendingTaskChip()); });
  const json = JSON.stringify(editor.getEditorState().toJSON());
  assert.match(json, /"pending":true/u, "the serialized chip keeps its pending state");
  await act(async () => { api.current!.setText(""); });
  await act(async () => { api.current!.setEditorStateJson(json); });
  assert.equal(chipDom(container)!.getAttribute("data-mention-pending"), "true", "the restored chip is still dashed");
  assert.equal(api.current!.getMarkdown(), `[Task](${taskLink}) `, "the restored chip copies out as a Markdown link");
  const settled = buildTaskLinkMention(taskLink, "Fix the chip settle");
  await act(async () => { api.current!.settleMention(taskLinkChipId(taskLink), { label: settled.label, markdown: settled.markdown, settled: true }); });
  assert.equal(chipDom(container)!.getAttribute("data-mention-pending"), null, "the restored chip settles like any other");
  await act(async () => { root.unmount(); });
});

test("the chip id, label and Markdown come from the link itself (pure helpers)", () => {
  assert.deepEqual(parseTaskLinkText(taskLink), { taskId: "task-17" }, "the paste route parses the same link the chip carries");
  const chip = buildTaskLinkMention(taskLink, "Ship it [now]");
  assert.equal(chip.id, taskLinkChipId(taskLink), "the settle id matches the insert id");
  assert.equal(chip.label, "Ship it [now]");
  assert.equal(chip.markdown, "[Ship it \\[now\\]](" + taskLink + ")", "bracket escaping keeps the Markdown link intact");
  assert.equal(buildTaskLinkMention(taskLink, "   ").label, "Task", "an empty title falls back to Task");
});
