// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/worktreeFolderLabel.row2562.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { worktreeFolderLabel } from "../src/git-action-menu/worktreeFolderLabel.js";

test("the folder name shows only when it differs from the branch's last segment", () => {
  assert.equal(worktreeFolderLabel({ path: "/w/trees/login-fix", branch: "feature/login" }), "login-fix");
  assert.equal(worktreeFolderLabel({ path: "/w/trees/login", branch: "feature/login" }), null);
  assert.equal(worktreeFolderLabel({ path: "/w/trees/main", branch: "main" }), null);
  assert.equal(worktreeFolderLabel({ path: "/w/trees/abc123/", branch: null }), "abc123", "a detached worktree always shows its folder");
  assert.equal(worktreeFolderLabel({ path: "C:\\work\\wt-1", branch: "topic" }), "wt-1");
  assert.equal(worktreeFolderLabel({ path: "/", branch: null }), "/", "a root path has no leaf, the path itself is shown");
});
