import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
registerHooks({ load(url, context, nextLoad) {
  if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
  return nextLoad(url, context);
} });
const { buildCiteMention } = await import("../src/lib/citeChip.js");

test("row 3138: Cite captures an editable empty comment with the immutable quote", () => {
  const mention = buildCiteMention({ workspacePath: "/w", sessionId: "task-1", rowId: 42, text: "original words" });
  assert.equal((mention as { data?: { citationComment?: string } }).data?.citationComment, "");
  assert.equal(mention.markdown, "[“original words”](task://task-1#row-42)");
});

import { $createParagraphNode, $createTextNode, $getNodeByKey, $getRoot, createEditor } from "lexical";
const { PromptMentionNode, $createPromptMentionNode, $isPromptMentionNode } = await import("../src/mentions/nodes/PromptMentionNode.js");
const { CitationNode, $isCitationNode, applyCitationComment } = await import("../src/mentions/nodes/CitationNode.js");
const { registerCitationComments } = await import("../src/mentions/CiteCommentPlugin.js");
const { $getPromptMarkdown, $getPromptSelectionMarkdown } = await import("../src/mentions/promptSerialization.js");

function setup() {
  const editor = createEditor({ namespace: "row3138", nodes: [PromptMentionNode, CitationNode], onError(error) { throw error; } });
  registerCitationComments(editor);
  const quote = buildCiteMention({ workspacePath: "/same-path", sessionId: "source", rowId: 42, text: "original [words]" });
  editor.update(() => {
    $getRoot().append($createParagraphNode().append($createTextNode("prefix "), $createPromptMentionNode(quote), $createTextNode(" suffix "), $createPromptMentionNode(quote)));
  }, { discrete: true });
  const keys = editor.getEditorState().read(() => $getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>().getChildren().filter($isCitationNode).map((node) => node.getKey()));
  assert.equal(keys.length, 2);
  return { editor, quote, keys };
}

test("row 3138: legacy cite migration keeps caret order, generic mentions and duplicate occurrences independent", () => {
  const { editor, keys, quote } = setup();
  const comment = "What about [markdown](x)?\n日本語 🦉";
  applyCitationComment(editor, { key: keys[1]!, comment, isCurrent: () => true });
  editor.getEditorState().read(() => {
    const first = $getNodeByKey(keys[0]!);
    const second = $getNodeByKey(keys[1]!);
    assert.ok($isCitationNode(first) && $isCitationNode(second));
    assert.equal(first.getComment(), "");
    assert.equal(second.getComment(), comment);
    assert.equal(second.getMention().id, quote.id);
    assert.equal(second.getMention().markdown, quote.markdown);
    assert.equal($getPromptMarkdown(), `prefix ${quote.markdown} suffix ${quote.markdown}\n${comment}`);
    assert.equal($getRoot().getTextContent().length, $getPromptMarkdown().length);
  });
  editor.update(() => {
    $getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>().append($createPromptMentionNode({ id: "ordinary", category: "sessions", label: "Task", value: "task://other", markdown: "[Task](task://other)" }));
  }, { discrete: true });
  editor.getEditorState().read(() => { assert.ok($isPromptMentionNode($getRoot().getFirstChildOrThrow().getLastChild())); });
});

test("row 3138: draft reload and stash JSON keep accepted comments, empty comments remain legacy compatible", () => {
  const { editor, keys, quote } = setup();
  applyCitationComment(editor, { key: keys[0]!, comment: "saved\ncomment", isCurrent: () => true });
  const saved = JSON.stringify(editor.getEditorState().toJSON());
  editor.setEditorState(editor.parseEditorState(saved));
  editor.getEditorState().read(() => {
    const node = $getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>().getChildren().find($isCitationNode)!;
    assert.equal(node.getComment(), "saved\ncomment");
    assert.equal(node.getMention().markdown, quote.markdown);
    assert.equal(node.getTextContent(), `${quote.markdown}\nsaved\ncomment`);
  });
  const restoredKeys = editor.getEditorState().read(() => $getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>().getChildren().filter($isCitationNode).map((node) => node.getKey()));
  applyCitationComment(editor, { key: restoredKeys[0]!, comment: "", isCurrent: () => true });
  editor.getEditorState().read(() => { assert.equal($getNodeByKey(restoredKeys[0]!)!.getTextContent(), quote.markdown); });
});

test("row 3138: stale scope/lifetime and deleted occurrence edits refuse mutation", () => {
  const { editor, keys } = setup();
  const before = JSON.stringify(editor.getEditorState().toJSON());
  applyCitationComment(editor, { key: keys[0]!, comment: "cross-workspace", isCurrent: () => false });
  assert.equal(JSON.stringify(editor.getEditorState().toJSON()), before);
  editor.update(() => { $getNodeByKey(keys[0]!)!.remove(); }, { discrete: true });
  const afterDelete = JSON.stringify(editor.getEditorState().toJSON());
  applyCitationComment(editor, { key: keys[0]!, comment: "deleted", isCurrent: () => true });
  assert.equal(JSON.stringify(editor.getEditorState().toJSON()), afterDelete);
});

test("row 3138: range copy uses canonical quote and comment once; immutable source does not dereference", () => {
  const { editor, keys, quote } = setup();
  applyCitationComment(editor, { key: keys[0]!, comment: "exact comment", isCurrent: () => true });
  editor.update(() => {
    const paragraph = $getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>();
    const selection = paragraph.select(0, paragraph.getChildrenSize());
    assert.equal($getPromptSelectionMarkdown(selection), `prefix ${quote.markdown}\nexact comment suffix ${quote.markdown}`);
  }, { discrete: true });
});

test("row 3138: malformed imported comment metadata cannot discard adjacent draft text", () => {
  const { editor } = setup();
  const json = editor.getEditorState().toJSON();
  const paragraph = json.root.children[0] as unknown as { children: Array<Record<string, unknown>> };
  paragraph.children[1]!.comment = { unsafe: "not a string" };
  paragraph.children[1]!.mention = null;
  editor.setEditorState(editor.parseEditorState(JSON.stringify(json)));
  editor.getEditorState().read(() => {
    const children = $getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>().getChildren();
    assert.equal(children[0]!.getTextContent(), "prefix ");
    assert.equal(children[2]!.getTextContent(), " suffix ");
    assert.equal((children[1] as InstanceType<typeof CitationNode>).getComment(), "");
  });
});

test("row 3138: plain-text preference uses the existing projection and keeps accepted comment metadata", async () => {
  const { registerPlainTextComposer } = await import("../src/prompt-editor/PlainTextComposerPlugin.js");
  const { editor, keys } = setup();
  applyCitationComment(editor, { key: keys[0]!, comment: "unchanged", isCurrent: () => true });
  const canonical = editor.getEditorState().read(() => $getPromptMarkdown());
  let unregister = registerPlainTextComposer(editor, true);
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  editor.getEditorState().read(() => {
    const node = $getNodeByKey(keys[0]!) as InstanceType<typeof CitationNode>;
    assert.equal(node.isPlainText(), true);
    assert.equal(node.getComment(), "unchanged");
    assert.equal($getPromptMarkdown(), canonical);
  });
  unregister(); unregister = registerPlainTextComposer(editor, false);
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  editor.getEditorState().read(() => { assert.equal(($getNodeByKey(keys[0]!) as InstanceType<typeof CitationNode>).isPlainText(), false); });
  unregister();
});

test("row 3138: importing a legacy mention snapshot after plugin registration upgrades it to an editable citation", async () => {
  const legacy = createEditor({ namespace: "legacy", nodes: [PromptMentionNode], onError(error) { throw error; } });
  legacy.update(() => { $getRoot().append($createParagraphNode().append($createPromptMentionNode(buildCiteMention({ workspacePath: "/w", sessionId: "s", rowId: 1, text: "old quote" })))); }, { discrete: true });
  const { editor } = setup();
  editor.setEditorState(editor.parseEditorState(JSON.stringify(legacy.getEditorState().toJSON())));
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  editor.getEditorState().read(() => { assert.ok($isCitationNode($getRoot().getFirstChildOrThrow<import("lexical").ParagraphNode>().getFirstChild())); });
});
