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
const { HistoryPlugin } = await import("@lexical/react/LexicalHistoryPlugin");
const { useLexicalComposerContext } = await import("@lexical/react/LexicalComposerContext");
const lexical = await import("lexical");
const { PromptMentionNode, $createPromptMentionNode } = await import("../src/mentions/nodes/PromptMentionNode.js");
const { CitationNode, CitationScopeContext, citationEditorScope } = await import("../src/mentions/nodes/CitationNode.js");
const { CiteCommentPlugin } = await import("../src/mentions/CiteCommentPlugin.js");
const { buildCiteMention } = await import("../src/lib/citeChip.js");
const { $getPromptMarkdown } = await import("../src/mentions/promptSerialization.js");
const { EditorApiPlugin, TextContentPlugin } = await import("../src/LexicalChatInput.js");
const { PromptClipboardPlugin } = await import("../src/mentions/PromptClipboardPlugin.js");
const { onChatHighlightRequest } = await import("../src/lib/chatHighlightBus.js");
const { persistV4ComposerDraft, readV4ComposerDraft } = await import("../src/v4/composer/composerDraftStore.js");
const { addPromptStash, listPromptStashes } = await import("../src/v4/composer/promptStashStore.js");

let editor: import("lexical").LexicalEditor;
const api = { current: null } as import("react").MutableRefObject<import("../src/LexicalChatInput.js").LexicalChatInputHandle | null>;
let submitCommands = 0;
let reportedDraft = "";
function Capture() {
  [editor] = useLexicalComposerContext();
  React.useEffect(() => editor.registerCommand(lexical.KEY_ENTER_COMMAND, () => { submitCommands += 1; return true; }, lexical.COMMAND_PRIORITY_HIGH), []);
  return null;
}
const quote = buildCiteMention({ workspacePath: "/same", sessionId: "source", rowId: 42, text: "immutable words" });
function Harness({ scope, remoteSessionId }: { scope?: string; remoteSessionId?: string }) {
  const scopeKey = scope ?? citationEditorScope({ workspacePath: "/same", workspaceIdentity: "remote:A", taskId: "task", remoteSessionId });
  return <CitationScopeContext.Provider value={scopeKey}><LexicalComposer initialConfig={{ namespace: "citation-dom", nodes: [PromptMentionNode, CitationNode], onError(error) { throw error; }, editorState() { lexical.$getRoot().append(lexical.$createParagraphNode().append(lexical.$createTextNode("before "), $createPromptMentionNode(quote), lexical.$createTextNode(" after"))); } }}>
    <PlainTextPlugin contentEditable={<ContentEditable aria-label="Prompt" />} ErrorBoundary={({ children }) => <>{children}</>} />
    <HistoryPlugin /><PromptClipboardPlugin />
    <TextContentPlugin onChange={(text) => { reportedDraft = text; }} />
    <EditorApiPlugin editorApiRef={api} citationScope={scopeKey} />
    {process.env.ORVLET_ROW3138_LEGACY_BASELINE === "1" ? null : <CiteCommentPlugin />}<Capture />
  </LexicalComposer></CitationScopeContext.Provider>;
}
const button = (container: HTMLElement, text: string) => {
  const node = Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent === text);
  assert.ok(node, `button ${text} exists`); return node;
};
async function click(node: HTMLElement) { await act(async () => { node.focus(); node.click(); }); }
async function enter(field: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}
const markdown = () => editor.getEditorState().read(() => $getPromptMarkdown());

test("row 3138: the real Lexical decorator edits inside its chip and cancels Escape, composition and stale scopes", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(<Harness scope='["remote:A","draft"]' />); });
  await click(button(container, "Edit comment"));
  let field = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Citation comment"]')!;
  assert.ok(field?.closest("[data-citation-chip]"), "editable field is physically inside the citation chip");
  const before = markdown();
  await enter(field, "[punctuation]\n日本語 🦉");
  await act(async () => { field.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { bubbles: true })); field.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })); });
  assert.equal(markdown(), before, "IME Enter does not accept or submit");
  await act(async () => { field.dispatchEvent(new dom.window.CompositionEvent("compositionend", { bubbles: true })); });
  await act(async () => { field.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  assert.equal(submitCommands, 0, "comment Enter never reaches the ordinary composer-priority submit command");
  await click(button(container, "Apply"));
  assert.equal(markdown(), `before ${quote.markdown}\n[punctuation]\n日本語 🦉 after`);
  assert.equal(reportedDraft, markdown(), "production onChange reports the canonical text used for draft length limits");
  assert.equal(reportedDraft.length, `before ${quote.markdown}\n[punctuation]\n日本語 🦉 after`.length);
  await click(button(container, "Edit comment"));
  field = container.querySelector("textarea")!;
  await enter(field, "discard");
  await act(async () => { field.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  assert.equal(container.querySelector("textarea"), null);
  assert.ok(markdown().includes("日本語"));
  await click(button(container, "Edit comment"));
  await enter(container.querySelector("textarea")!, "cross-workspace");
  const staleApply = button(container, "Apply");
  await act(async () => { root.render(<Harness scope='["remote:B","draft"]' />); });
  await click(staleApply);
  assert.equal(container.querySelector("textarea"), null);
  assert.ok(!markdown().includes("cross-workspace"));
  await act(async () => { root.render(<Harness scope='["remote:A","draft"]' />); });
  assert.equal(container.querySelector("textarea"), null, "returning to a scope cannot resurrect the old form");
  await act(async () => { root.unmount(); }); container.remove();
});

test("row 3138: native comment clipboard cannot copy, cut or paste the retained outer selection", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(<Harness scope="clipboard" />); });
  let clipboardCommands = 0;
  const unregister = [lexical.COPY_COMMAND, lexical.CUT_COMMAND, lexical.PASTE_COMMAND].map((command) =>
    editor.registerCommand(command, () => { clipboardCommands += 1; return false; }, lexical.COMMAND_PRIORITY_CRITICAL));
  for (const kind of ["paste", "copy", "cut"]) {
    await act(async () => { editor.update(() => { lexical.$getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>().getFirstChildOrThrow<import("lexical").TextNode>().select(0, 6); }, { discrete: true }); });
    await click(button(container, "Edit comment"));
    const field = container.querySelector<HTMLTextAreaElement>("textarea")!;
    await enter(field, "native comment buffer");
    const before = markdown();
    let copied: string | undefined;
    const event = new dom.window.Event(kind, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { types: ["text/plain"], getData: (type: string) => type === "text/plain" ? "PASTE CANARY" : "", setData: (_type: string, value: string) => { copied = value; } } });
    await act(async () => { field.dispatchEvent(event); });
    assert.equal(clipboardCommands, 0, `${kind} must not reach outer Lexical clipboard commands`);
    assert.equal(event.defaultPrevented, false, `${kind} leaves native field default action available`);
    assert.equal(markdown(), before, `${kind} preserves the accepted outer draft`);
    assert.equal(copied, undefined, `${kind} cannot copy the outer draft`);
    assert.equal(field.value, "native comment buffer");
    await click(button(container, "Cancel"));
  }
  for (const dispose of unregister) dispose();
  await act(async () => { root.unmount(); }); container.remove();
});

test("row 3138: actual input API retains a middle caret across transcript selection and rejects an old scope snapshot", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const transcript = document.createElement("p"); transcript.textContent = "assistant selected words"; document.body.append(transcript);
  const root = createRoot(container);
  await act(async () => { root.render(<Harness scope='["remote:A","task"]' />); });
  await act(async () => { api.current!.setText("prefix suffix"); });
  const input = container.querySelector<HTMLElement>('[contenteditable="true"]')!;
  await act(async () => {
    input.focus();
    const text = document.createTreeWalker(input, NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange(); range.setStart(text, 7); range.collapse(true);
    document.getSelection()!.removeAllRanges(); document.getSelection()!.addRange(range);
    document.dispatchEvent(new dom.window.Event("selectionchange"));
  });
  const selectTranscript = async () => act(async () => {
    input.blur();
    const range = document.createRange(); range.selectNodeContents(transcript);
    document.getSelection()!.removeAllRanges(); document.getSelection()!.addRange(range);
    document.dispatchEvent(new dom.window.Event("selectionchange"));
  });
  await selectTranscript();
  await act(async () => { api.current!.insertMention(quote); });
  assert.equal(markdown(), `prefix ${quote.markdown} suffix`);
  await act(async () => { api.current!.setText("prefix suffix"); });
  await act(async () => {
    editor.update(() => { const text = lexical.$getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>().getFirstChildOrThrow(); if (lexical.$isTextNode(text)) text.select(7, 7); }, { discrete: true });
  });
  await selectTranscript();
  await act(async () => { root.render(<Harness scope='["remote:B","task"]' />); });
  await act(async () => { api.current!.insertMention(quote); });
  assert.equal(markdown(), `prefix suffix${quote.markdown} `, "old workspace caret is refused even when the old text nodes still exist");
  await act(async () => { root.unmount(); }); container.remove(); transcript.remove();
});

test("row 3138: production draft persistence, cold restore, stash, clipboard and undo preserve quote plus comment", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(<Harness scope='["remote:A","task"]' />); });
  await click(button(container, "Edit comment"));
  await enter(container.querySelector("textarea")!, "persisted\ncomment");
  await click(button(container, "Apply"));
  const accepted = markdown();
  await act(async () => { editor.dispatchCommand(lexical.UNDO_COMMAND, undefined); });
  assert.equal(markdown(), `before ${quote.markdown} after`, "one undo removes the accepted comment");
  await act(async () => { editor.dispatchCommand(lexical.REDO_COMMAND, undefined); });
  assert.equal(markdown(), accepted);
  const snapshot = JSON.stringify(editor.getEditorState().toJSON());
  persistV4ComposerDraft("/same", "remote:A", "task", { text: accepted, editorStateJson: snapshot });
  assert.equal(readV4ComposerDraft("/same", "remote:B", "task"), null, "remote identities sharing a path keep separate drafts");
  const loaded = readV4ComposerDraft("/same", "remote:A", "task")!;
  const stash = addPromptStash({ ...loaded, attachments: [] })!;
  const restoredStash = listPromptStashes().find((entry) => entry.id === stash.id)!;
  const cold = lexical.createEditor({ namespace: "cold-3138", nodes: [PromptMentionNode, CitationNode], onError(error) { throw error; } });
  cold.setEditorState(cold.parseEditorState(restoredStash.editorStateJson!));
  cold.getEditorState().read(() => {
    assert.equal($getPromptMarkdown(), accepted);
    const node = lexical.$getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>().getChildren().find((candidate) => candidate instanceof CitationNode) as InstanceType<typeof CitationNode>;
    assert.equal(node.getComment(), "persisted\ncomment");
  });
  let copied = "";
  await act(async () => {
    editor.update(() => {
      const paragraph = lexical.$getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>(); paragraph.select(0, paragraph.getChildrenSize());
    }, { discrete: true });
    const event = new dom.window.Event("copy", { cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { setData(kind: string, value: string) { assert.equal(kind, "text/plain"); copied = value; } } });
    editor.dispatchCommand(lexical.COPY_COMMAND, event as ClipboardEvent);
  });
  assert.equal(copied, accepted, "actual clipboard plugin emits quote and comment exactly once");
  const highlights: unknown[] = [];
  const unsubscribe = onChatHighlightRequest((request) => highlights.push(request));
  await click(button(container, quote.label));
  unsubscribe();
  assert.deepEqual(highlights, [{ taskId: "source", workspacePath: "/same", query: "immutable words", snippet: "immutable words" }], "quote navigation carries the saved excerpt for the existing source highlight fallback");
  await click(button(container, "Edit comment"));
  await enter(container.querySelector("textarea")!, "stale after restore");
  const staleApply = button(container, "Apply");
  await act(async () => { api.current!.setEditorStateJson(snapshot); });
  await click(staleApply);
  assert.equal(markdown(), accepted);
  assert.equal(container.querySelector("textarea"), null);
  await act(async () => { root.unmount(); }); container.remove();
});

test("row 3138: the production scope builder fences remote-session route changes with identity and task unchanged", async () => {
  assert.notEqual(citationEditorScope({ workspacePath: "/same", workspaceIdentity: "remote:A", taskId: "task", remoteSessionId: "route-A" }), citationEditorScope({ workspacePath: "/same", workspaceIdentity: "remote:A", taskId: "task", remoteSessionId: "route-B" }));
  assert.notEqual(citationEditorScope({ workspacePath: "/same", taskId: null }), citationEditorScope({ workspacePath: "/same", taskId: "draft" }));
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(<Harness remoteSessionId="route-A" />); });
  await click(button(container, "Edit comment"));
  await enter(container.querySelector("textarea")!, "stale route comment");
  const stale = button(container, "Apply");
  await act(async () => { root.render(<Harness remoteSessionId="route-B" />); });
  await click(stale);
  assert.equal(container.querySelector("textarea"), null);
  assert.ok(!markdown().includes("stale route comment"));
  await act(async () => { api.current!.setText("prefix suffix"); editor.update(() => {
    const text = lexical.$getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>().getFirstChildOrThrow(); if (lexical.$isTextNode(text)) text.select(7, 7);
  }, { discrete: true }); });
  await act(async () => { root.render(<Harness remoteSessionId="route-C" />); });
  await act(async () => { api.current!.insertMention(quote); });
  assert.equal(markdown(), `prefix suffix${quote.markdown} `, "route change also refuses the old retained caret even with live identical node keys");
  await act(async () => { root.unmount(); }); container.remove();
});

test("row 3138: keyboard Backspace removes an entire citation and its comment at the boundary", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(<Harness remoteSessionId="route-A" />); });
  await click(button(container, "Edit comment"));
  await enter(container.querySelector("textarea")!, "remove me with quote");
  await click(button(container, "Apply"));
  const input = container.querySelector<HTMLElement>('[contenteditable="true"]')!;
  await act(async () => {
    input.focus();
    editor.update(() => { lexical.$getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>().select(2, 2); }, { discrete: true });
    input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
  });
  assert.equal(markdown(), "before  after");
  assert.equal(container.querySelector("[data-citation-chip]"), null);
  await act(async () => { root.unmount(); }); container.remove();
});
