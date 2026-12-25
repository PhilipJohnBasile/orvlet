// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/attachment-preview-read.row2392.test.ts
// Row 2392: the Host serves a sent attachment for in-app preview only for kinds the app can preview.
import assert from "node:assert/strict";
import test from "node:test";
import { decodePromptAttachmentDataUrl } from "../src/app/app-attachment-operations.ts";

const dataUrl = (mime: string, text: string) => `data:${mime};base64,${Buffer.from(text).toString("base64")}`;

test("audio and text attachments are readable for preview, a Word document is not", () => {
  for (const mime of ["audio/mpeg", "audio/wav", "text/plain", "text/markdown", "application/json", "image/png", "video/mp4", "application/pdf"]) {
    const result = decodePromptAttachmentDataUrl(dataUrl(mime, "payload"), mime, 1024);
    assert.equal(result.mediaType, mime);
    assert.equal(Buffer.from(result.bytes).toString(), "payload");
  }
  assert.throws(
    () => decodePromptAttachmentDataUrl(dataUrl("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "x"), "application/zip", 1024),
    /previewNotMedia/u,
  );
});

test("an oversized attachment is still refused", () => {
  assert.throws(() => decodePromptAttachmentDataUrl(dataUrl("text/plain", "x".repeat(2000)), "text/plain", 100), /previewTooLarge/u);
});
