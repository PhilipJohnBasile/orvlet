import assert from "node:assert/strict";
import test from "node:test";
import { checkBriefBudget } from "../src/runtime/turn-briefs/budget.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";

function fixture() {
  const facts = { totalTokens: 30, costUsd: 0.2 as number | null, unknownRequests: 0, unknownCostRequests: 0, historyComplete: true };
  const target = { tokensUsed: 70, tokenBudget: 99, costBudgetUsd: null as number | null, time: { created: 1 } };
  const calls: unknown[] = [];
  const runtime = { sessionId: "s", sessionStore: {
    readTarget: async () => target,
    queryModelUsageSince: async (input: unknown) => { calls.push(input); return facts; },
    queryDescendantUsageSince: async () => ({ totalTokens: 0, costUsd: 0 }),
  } } as unknown as AgentRuntimeInternal;
  return { runtime, facts, target, calls };
}
test("goal tokens add persisted auxiliary usage once; unknown usage and mixed cost fail closed", async () => {
  const f = fixture();
  await assert.rejects(checkBriefBudget(f.runtime), /budget/u);
  f.target.tokenBudget = 101;
  await checkBriefBudget(f.runtime);
  f.facts.unknownRequests = 1;
  await assert.rejects(checkBriefBudget(f.runtime), /unreported usage/u);
  f.facts.unknownRequests = 0;
  f.target.costBudgetUsd = 1;
  f.facts.unknownCostRequests = 1;
  await assert.rejects(checkBriefBudget(f.runtime), /unpriced/u);
  f.facts.unknownCostRequests = 0;
  f.target.costBudgetUsd = 0.3;
  await checkBriefBudget(f.runtime); // 0.2 is already the complete task sum, not 0.2 + auxiliary 0.2.
});
test("automatic briefs respect the completed automation's token and cost window without restarting it", async () => {
  const f = fixture();
  f.target.tokenBudget = 1000;
  await assert.rejects(checkBriefBudget(f.runtime, { budget: undefined, startedAt: 5, mainTokens: 20, mainCostUsd: 0 }), /automation budget/u);
  await assert.rejects(checkBriefBudget(f.runtime, { budget: { tokenBudget: 40 }, startedAt: 5, mainTokens: 20, mainCostUsd: 0 }), /budget/u);
  await assert.rejects(checkBriefBudget(f.runtime, { budget: { costBudgetUsd: 0.2 }, startedAt: 5, mainTokens: 20, mainCostUsd: 0.1 }), /budget/u);
  await checkBriefBudget(f.runtime, { budget: { tokenBudget: 60, costBudgetUsd: 1 }, startedAt: 5, mainTokens: 20, mainCostUsd: 0.1 });
  assert.ok(f.calls.some((input) => (input as { since: number }).since === 5));
});


test("expired accounting windows refuse budgeted briefs but do not block unbudgeted historical generation", async () => {
  const f = fixture();
  f.facts.historyComplete = false;
  await assert.rejects(checkBriefBudget(f.runtime), /expired usage history/u);
  f.target.tokenBudget = 0;
  await checkBriefBudget(f.runtime);
});
