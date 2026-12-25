// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/gitBranchWorktreeMissing.row2487.test.ts
// Row 2487: the missing-worktree-folder issue has its own message and the English strings exist.
import assert from "node:assert/strict";
import test from "node:test";
import { resolveGitBranchIssueMessageId } from "../src/git-branch-switcher/display.js";
import enUS from "../src/i18n/locales/en-US.js";

test("a deleted worktree folder maps to a specific message with a remove-record action label", () => {
  const id = resolveGitBranchIssueMessageId({ code: "worktree-folder-missing", message: "m", detail: "/x" });
  assert.equal(id, "git.branchSwitcher.error.worktreeFolderMissing");
  const messages = enUS as Record<string, string>;
  assert.match(messages[id!]!, /\{branchName\} was deleted/u);
  assert.ok(messages["git.branchSwitcher.error.removeWorktreeRecord"]);
  assert.ok(messages["git.branchSwitcher.worktreeRecordRemoved"]);
});
