import assert from "node:assert/strict";
import test from "node:test";
import { foldTypographicQuotes } from "../src/v4/conversationFindIndex.ts";
import { supportedImageAttachmentMime } from "../../shared/src/imageAttachmentFormats.ts";
import { terminalTextToLines } from "../../services/src/terminal/terminalOutputBuffer.ts";

test("curly and straight quotes fold to each other without moving offsets", () => {
  const text = "She said “don’t”";
  const folded = foldTypographicQuotes(text);
  assert.equal(folded, 'She said "don\'t"');
  assert.equal(folded.length, text.length);
  assert.equal(folded.toLowerCase().indexOf(foldTypographicQuotes("don’t")), text.indexOf("don"));
});

test("generic image MIME aliases are accepted and normalised", () => {
  assert.equal(supportedImageAttachmentMime("image/pjpeg"), "image/jpeg");
  assert.equal(supportedImageAttachmentMime("image/x-png; charset=binary"), "image/png");
  assert.equal(supportedImageAttachmentMime("image/jpg"), "image/jpeg");
  assert.equal(supportedImageAttachmentMime("image/bmp"), undefined);
});

test("an unterminated OSC drops only itself; C1 characters and later output stay", () => {
  const lines = terminalTextToLines("before\n\u001b]0;window title with no end\nafter \u0085 kept\n");
  assert.deepEqual(lines.slice(0, 3), ["before", "", "after \u0085 kept"]);
  const terminated = terminalTextToLines("\u001b]0;title\u0007visible\n");
  assert.deepEqual(terminated, ["visible", ""]);
  const tail = terminalTextToLines("done\u001b]0;half");
  assert.deepEqual(tail, ["done"]);
});
