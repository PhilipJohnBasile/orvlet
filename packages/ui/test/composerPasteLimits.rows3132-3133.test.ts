import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMPOSER_DRAFT_MAX_CHARS,
  MAX_CHAT_ATTACHMENTS,
  composerDraftLimitMessage,
  shouldCreateClipboardTextAttachment,
} from "../src/lib/chatAttachments.js";
import { hostImagePreparationFor, isHeicImageFile } from "../src/lib/imageHostPreparation.js";

test("row 3132: a paste attaches at 32 KiB or when it would pass the 120,000-character draft limit", () => {
  assert.equal(shouldCreateClipboardTextAttachment("a".repeat(32 * 1024 - 1)), false);
  assert.equal(shouldCreateClipboardTextAttachment("a".repeat(32 * 1024)), true);
  // Multibyte text counts bytes: 11,000 three-byte characters are 33,000 bytes.
  assert.equal(shouldCreateClipboardTextAttachment("€".repeat(11_000)), true);
  assert.equal(shouldCreateClipboardTextAttachment("short", COMPOSER_DRAFT_MAX_CHARS - 5), false);
  assert.equal(shouldCreateClipboardTextAttachment("shorter", COMPOSER_DRAFT_MAX_CHARS - 5), true);
  assert.equal(shouldCreateClipboardTextAttachment(""), false);
});

test("row 3132: an over-limit draft explains the limit", () => {
  assert.equal(composerDraftLimitMessage(COMPOSER_DRAFT_MAX_CHARS), null);
  assert.match(composerDraftLimitMessage(COMPOSER_DRAFT_MAX_CHARS + 1) ?? "", /120,000 character limit/u);
});

test("row 3133: 100 attachments per message; HEIC converts and oversize stills downscale", () => {
  assert.equal(MAX_CHAT_ATTACHMENTS, 100);
  const mb = 1024 * 1024;
  assert.equal(isHeicImageFile({ name: "IMG_1.HEIC", type: "" }), true);
  assert.equal(hostImagePreparationFor({ name: "a.heic", type: "image/heic", size: 100 }, 10 * mb), "convert");
  assert.equal(hostImagePreparationFor({ name: "a.png", type: "image/png", size: 11 * mb }, 10 * mb), "downscale");
  assert.equal(hostImagePreparationFor({ name: "a.png", type: "image/png", size: 9 * mb }, 10 * mb), null);
  assert.equal(hostImagePreparationFor({ name: "notes.txt", type: "text/plain", size: 99 * mb }, 10 * mb), null);
});
