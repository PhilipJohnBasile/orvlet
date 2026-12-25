// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/image-attachment-max-dimension.row2083.test.ts
// specs/image-attachment-guard.md (row 2083): attached images are downscaled to 1568 px unless the Host
// says "original" (2000 px); unusable values fall back to the default and the range is clamped.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_IMAGE_ATTACHMENT_DIMENSION, MAX_IMAGE_ATTACHMENT_DIMENSION, imageAttachmentMaxDimension } from "../src/runtime/types.ts";

test("default is 1568 px", () => {
  assert.equal(DEFAULT_IMAGE_ATTACHMENT_DIMENSION, 1568);
  assert.equal(imageAttachmentMaxDimension({}), 1568);
  assert.equal(imageAttachmentMaxDimension({ ORVLET_IMAGE_MAX_EDGE: "" }), 1568);
  assert.equal(imageAttachmentMaxDimension({ ORVLET_IMAGE_MAX_EDGE: "wide" }), 1568);
});

test("Original quality is 2000 px and nothing exceeds it", () => {
  assert.equal(imageAttachmentMaxDimension({ ORVLET_IMAGE_MAX_EDGE: "2000" }), 2000);
  assert.equal(imageAttachmentMaxDimension({ ORVLET_IMAGE_MAX_EDGE: "9000" }), MAX_IMAGE_ATTACHMENT_DIMENSION);
  assert.equal(imageAttachmentMaxDimension({ ORVLET_IMAGE_MAX_EDGE: "10" }), 256);
});
