// Row 3193: the title-instructions row is layered too; Reset all clears only its wording.
// Run with: cd packages/ui && ../../node_modules/.bin/tsx --test test/titleInstructionOverrides.row3193.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { clearTitleInstructionOverrides } from "../src/settings/titleInstructionOverrides.ts";

test("row 3193: Reset all on title instructions keeps the image limits", () => {
  const overrides = {
    "/work/a": { titleInstructions: "Ticket first", imageAttachmentMaxMb: 20 },
    "/work/b": { titleInstructions: "Under six words" },
    "/work/c": { imageAttachmentMaxMb: 30 },
  };
  assert.deepEqual(clearTitleInstructionOverrides(overrides), {
    "/work/a": { imageAttachmentMaxMb: 20 },
    "/work/c": { imageAttachmentMaxMb: 30 },
  });
});
