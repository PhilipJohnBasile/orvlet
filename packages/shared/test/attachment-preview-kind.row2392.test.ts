// Run with: pnpm exec tsx --test packages/shared/test/attachment-preview-kind.row2392.test.ts
// Row 2392 (specs/conversation-actions.md, "Attachment previews"): which attachments open in an in-app preview.
import assert from "node:assert/strict";
import test from "node:test";
import { attachmentPreviewKind, isDialogPreviewKind, textPreviewFromBytes, TEXT_PREVIEW_MAX_BYTES } from "../src/attachment-preview-kind.ts";

test("images, video, PDF, audio and text-like documents get a preview; Office files and binaries do not", () => {
  assert.equal(attachmentPreviewKind("image/png"), "image");
  assert.equal(attachmentPreviewKind("video/mp4"), "video");
  assert.equal(attachmentPreviewKind("application/pdf; charset=binary"), "pdf");
  assert.equal(attachmentPreviewKind("audio/mpeg"), "audio");
  assert.equal(attachmentPreviewKind("audio/wav"), "audio");
  for (const type of ["text/plain", "text/markdown", "text/csv", "application/json", "application/ld+json", "application/xml"]) {
    assert.equal(attachmentPreviewKind(type), "text", type);
  }
  assert.equal(attachmentPreviewKind("application/octet-stream", "notes.md"), "text");
  assert.equal(attachmentPreviewKind("", "data.csv"), "text");
  for (const [type, name] of [
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "a.docx"],
    ["application/zip", "a.zip"],
    ["application/octet-stream", "a.bin"],
    ["application/octet-stream", "noextension"],
  ] as const) {
    assert.equal(attachmentPreviewKind(type, name), undefined, `${type} ${name}`);
  }
  assert.equal(isDialogPreviewKind("audio"), true);
  assert.equal(isDialogPreviewKind("text"), true);
  assert.equal(isDialogPreviewKind("pdf"), false);
  assert.equal(isDialogPreviewKind(undefined), false);
});

test("a text preview is capped and says when it was cut", () => {
  const small = textPreviewFromBytes(new TextEncoder().encode("héllo\nworld"));
  assert.deepEqual(small, { text: "héllo\nworld", truncated: false });
  const big = textPreviewFromBytes(new Uint8Array(TEXT_PREVIEW_MAX_BYTES + 10).fill(65));
  assert.equal(big.truncated, true);
  assert.equal(big.text.length, TEXT_PREVIEW_MAX_BYTES);
  assert.equal(textPreviewFromBytes(new Uint8Array([0xff, 0x41])).text.endsWith("A"), true, "invalid UTF-8 does not throw");
});
