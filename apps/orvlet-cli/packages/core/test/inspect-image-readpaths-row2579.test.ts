// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/inspect-image-readpaths-row2579.test.ts
// Row 2579: InspectImage reports the image file it reads so the outside-the-project approval can ask about its folder.
import assert from "node:assert/strict";
import test from "node:test";
import { inspectImageToolEntry } from "../src/tool/handlers/inspect-image.ts";

test("InspectImage declares the file it reads", () => {
  assert.deepEqual(inspectImageToolEntry.readPaths?.({ file_path: "/data/photos/a.png" }), ["/data/photos/a.png"]);
});

test("a missing or empty file_path declares nothing", () => {
  assert.deepEqual(inspectImageToolEntry.readPaths?.({}), []);
  assert.deepEqual(inspectImageToolEntry.readPaths?.({ file_path: "  " }), []);
  assert.deepEqual(inspectImageToolEntry.readPaths?.(null), []);
});
