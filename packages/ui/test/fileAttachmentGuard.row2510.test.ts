import assert from "node:assert/strict";
import test from "node:test";
import { FILE_ATTACHMENT_MAX_BYTES, fileAttachmentSizeProblem } from "../src/lib/fileAttachmentGuard.js";

test("any file up to the limit is allowed", () => {
  assert.equal(fileAttachmentSizeProblem("a.xyz", 1), null);
  assert.equal(fileAttachmentSizeProblem("a.bin", FILE_ATTACHMENT_MAX_BYTES), null);
});
test("a file over the limit is refused with its size and the limit", () => {
  assert.equal(
    fileAttachmentSizeProblem("big.mov", 24 * 1024 * 1024),
    "big.mov is 24 MB, more than the 20 MB limit for attachments.",
  );
});
