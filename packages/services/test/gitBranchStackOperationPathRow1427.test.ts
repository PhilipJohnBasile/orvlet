import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { writableUnitOf } from "@orvlet/shared";
import { createGitBranchStackStore } from "../src/git/branchStackStore.js";

// Row 1427: the real desktop's Git runs under the private-state guard, which only allows Git to
// create checkouts in the writable storage subfolders. An operation checkout elsewhere in the
// storage root failed with "Operation not permitted" in the real Electron app.
test("branch-stack operation worktrees are one write unit inside the writable worktrees subfolder", () => {
  const root = "/fixture/home/.orvlet";
  const store = createGitBranchStackStore(() => root);
  const scope = { workspaceKey: "/fixture/repo", repositoryId: "a".repeat(64) };
  const operationId = "9f85b22b-3a78-4b29-81b6-5cf073096e24";
  const path = store.operationWorktreePath(scope, operationId, "stack-a");
  assert.ok(path.startsWith(join(root, "worktrees", ".branch-stack-operations") + "/"));
  assert.doesNotMatch(path, /git-branch-stacks/u);
  assert.equal(writableUnitOf(path, [root]), path, "the checkout itself is the write unit");
  const other = store.operationWorktreePath(scope, operationId, "stack-b");
  assert.notEqual(other, path, "each branch has its own operation checkout");
});
