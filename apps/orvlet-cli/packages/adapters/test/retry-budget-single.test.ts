// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/retry-budget-single.test.ts
// specs/model-routing-and-review-loops.md "Failure semantics": review requests use a one-attempt
// budget, so the transport never retries them; other budgets are unchanged.
import assert from "node:assert/strict";
import test from "node:test";
import { ModelRetryBudget } from "@orvlet/contracts";
import {
  retryAttemptLoopContinues,
  retryBudgetAllows,
  retryBudgetMaxAttempts,
} from "../src/model/retry-budget.ts";

test("a single-attempt budget allows the first attempt only", () => {
  assert.equal(retryAttemptLoopContinues(ModelRetryBudget.Single, 1, 11), true);
  assert.equal(retryAttemptLoopContinues(ModelRetryBudget.Single, 2, 11), false);
  assert.equal(retryBudgetAllows(ModelRetryBudget.Single, 0, 11), false);
  assert.equal(retryBudgetMaxAttempts(ModelRetryBudget.Single, 11), 1);
});

test("default and unbounded budgets are unchanged", () => {
  assert.equal(retryAttemptLoopContinues(ModelRetryBudget.Default, 5, 11), true);
  assert.equal(retryBudgetAllows(ModelRetryBudget.Default, 3, 11), true);
  assert.equal(retryBudgetMaxAttempts(ModelRetryBudget.Default, 11), 11);
  assert.equal(retryAttemptLoopContinues(ModelRetryBudget.Unbounded, 500, 11), true);
  assert.equal(retryBudgetMaxAttempts(ModelRetryBudget.Unbounded, 11), 0);
});
