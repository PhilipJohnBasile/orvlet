// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/reviewScopeFailure.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { SCOPE_KEPT_NOTICE, isVanishedScopeError } from "../src/GitPane/reviewScopes.js";

test("only the Host's named vanished-commit error resets the scope (row 2106)", () => {
  assert.equal(isVanishedScopeError('"1a2b3c4" is not a branch or commit in this repository.'), true);
  assert.equal(isVanishedScopeError("Git timed out after 10 s."), false);
  assert.equal(isVanishedScopeError("connect ECONNRESET"), false);
  assert.equal(isVanishedScopeError("Nothing to review: commit 1a2b3c4 is empty."), false);
  assert.match(SCOPE_KEPT_NOTICE, /last good list/);
});
