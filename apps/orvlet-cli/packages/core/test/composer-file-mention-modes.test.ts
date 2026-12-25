// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/composer-file-mention-modes.test.ts
// File mention modes (specs/file-mention-modes.md): contents and summary links become references; a
// plain path link does not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { composerReferenceToolCall, parseComposerContextReferences } from "../src/runtime/methods/composer-context.ts";

test("a contents link is a fileMention reference that reads the relative path", () => {
  const refs = parseComposerContextReferences("Look at [a b.ts](file-contents://src%2Fa%20b.ts) and [x](./plain.ts)");
  assert.equal(refs.length, 1);
  assert.deepEqual({ ...refs[0], index: 0 }, { kind: "fileMention", index: 0, mode: "contents", path: "src/a b.ts" });
  const call = composerReferenceToolCall(refs[0]!);
  assert.equal(call.name, "Read");
  assert.deepEqual(call.input, { file_path: "src/a b.ts" });
});

test("a summary link is a fileMention reference in summary mode; a path link adds none", () => {
  const refs = parseComposerContextReferences("[n](file-summary://n.md) [p](./p.md)");
  assert.deepEqual(refs.map((ref) => ref.kind === "fileMention" && ref.mode), ["summary"]);
  assert.equal(parseComposerContextReferences("[p](./p.md)").length, 0);
});
