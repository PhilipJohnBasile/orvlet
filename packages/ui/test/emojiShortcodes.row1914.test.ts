// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/emojiShortcodes.row1914.test.ts
// Row 1914 (specs/composer-emoji-shortcodes.md): :name: becomes the emoji at the caret, a partial
// shortcode is suggested, and the settings schema carries the on/off switch.
import assert from "node:assert/strict";
import test from "node:test";
import { $createParagraphNode, $createTextNode, $getRoot, createEditor, type LexicalEditor } from "lexical";
import {
  appSettingsSchema,
  completedEmojiShortcode,
  emojiForShortcode,
  partialEmojiShortcode,
  suggestEmojiShortcodes,
} from "@orvlet/shared";
import { registerEmojiShortcodeReplacement } from "../src/prompt-editor/EmojiShortcodePlugin.js";

test("a completed shortcode is found only at a word start and only when known", () => {
  assert.deepEqual(completedEmojiShortcode("I love it :heart:"), { start: 10, length: 7, emoji: "❤️" });
  assert.equal(completedEmojiShortcode(":rocket:")?.emoji, "🚀");
  assert.equal(completedEmojiShortcode("(:tada:")?.emoji, "🎉");
  assert.equal(completedEmojiShortcode("see http://x:80:"), null);
  assert.equal(completedEmojiShortcode("at 10:30:"), null);
  assert.equal(completedEmojiShortcode(":notarealcode:"), null);
  assert.equal(completedEmojiShortcode("::"), null);
  assert.equal(emojiForShortcode("HEART"), "❤️");
});

test("a partial shortcode needs two characters and lists prefix matches first", () => {
  assert.equal(partialEmojiShortcode("hello :h"), null);
  assert.deepEqual(partialEmojiShortcode("hello :he"), { start: 6, query: "he" });
  assert.equal(partialEmojiShortcode("http://exa"), null);
  assert.equal(partialEmojiShortcode("10:30"), null);
  const items = suggestEmojiShortcodes("heart");
  assert.ok(items.length > 1 && items.length <= 8);
  assert.equal(items[0]!.name, "heart");
  assert.ok(items.every((item) => item.name.includes("heart")));
  assert.deepEqual(suggestEmojiShortcodes("h"), []);
  assert.deepEqual(suggestEmojiShortcodes("zzzzqq"), []);
});

function editorWith(text: string): LexicalEditor {
  const editor = createEditor({ onError: (error) => { throw error; } });
  editor.update(() => {
    const paragraph = $createParagraphNode();
    paragraph.append($createTextNode(text));
    $getRoot().clear().append(paragraph);
    paragraph.selectEnd();
  }, { discrete: true });
  return editor;
}

const textOf = (editor: LexicalEditor) => editor.getEditorState().read(() => $getRoot().getTextContent());

test("typing the closing colon replaces :name: with the emoji; the replacement can be turned off", () => {
  const editor = editorWith("go ");
  const unregister = registerEmojiShortcodeReplacement(editor);
  editor.update(() => {
    const paragraph = $getRoot().getFirstChild()!;
    const selection = paragraph.selectEnd();
    selection.insertText(":rocket:");
  }, { discrete: true });
  assert.equal(textOf(editor), "go 🚀");
  unregister();
  editor.update(() => { $getRoot().getFirstChild()!.selectEnd().insertText(" :tada:"); }, { discrete: true });
  assert.equal(textOf(editor), "go 🚀 :tada:");
});

test("the settings schema defaults emoji shortcodes on and accepts off", () => {
  const defaults = appSettingsSchema.parse({});
  assert.equal(defaults.composerEmojiShortcodes, true);
  assert.equal(appSettingsSchema.parse({ composerEmojiShortcodes: false }).composerEmojiShortcodes, false);
  assert.equal(appSettingsSchema.parse({ composerEmojiShortcodes: "junk" }).composerEmojiShortcodes, true);
});
