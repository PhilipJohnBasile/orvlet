// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/conflictResolutionPrompt.test.ts
// specs/merge-conflicts.md, "Ask the agent to resolve": the steer names the operation and files,
// points at ResolveConflicts and forbids staging, committing and continuing.
import assert from "node:assert/strict";
import test from "node:test";
import { buildConflictResolutionMessage, CONFLICT_PROMPT_MAX_FILES } from "../src/lib/conflictResolutionPrompt.js";

test("the message names the operation and files and forbids staging or continuing", () => {
  const text = buildConflictResolutionMessage({ operation: "merge", files: ["src/a.ts", "b.md"] });
  assert.match(text, /^Please resolve the merge conflicts in this workspace \(2 files\):\n- src\/a\.ts\n- b\.md\n/u);
  assert.match(text, /Call ResolveConflicts/u);
  assert.match(text, /Do not stage, commit, continue, skip or abort anything/u);
});

test("an unknown operation and a long file list", () => {
  const files = Array.from({ length: CONFLICT_PROMPT_MAX_FILES + 3 }, (_, index) => `f${index}.txt`);
  const text = buildConflictResolutionMessage({ operation: null, files });
  assert.match(text, /^Please resolve the conflicts in this workspace \(53 files\):/u);
  assert.match(text, /- …and 3 more/u);
  assert.doesNotMatch(text, /f50\.txt/u);
  assert.match(buildConflictResolutionMessage({ operation: "rebase", files: ["x"] }), /rebase conflicts in this workspace \(1 file\)/u);
});
