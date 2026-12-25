// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskCostWithSubagents.row2071.test.ts
// specs/model-cost-and-budgets.md, "Showing cost" (row 2071): the task total includes subagent spend.
import assert from "node:assert/strict";
import test from "node:test";
import { formatCostSummary, summarizeRecordedCosts, summarizeTaskTotalCosts } from "@orvlet/shared/model-cost";
import enUS from "../src/i18n/locales/en-US.js";

const model = (patch: Record<string, unknown> = {}) => ({
  providerId: "p",
  modelId: "m",
  requestCount: 3,
  inputTokens: 1000,
  cacheReadTokens: 200,
  outputTokens: 400,
  costUsd: 0.01,
  unpricedTokens: 0,
  ...patch,
});
const agent = (depth: number, patch: Record<string, unknown> = {}) => ({
  depth,
  requestCount: 1,
  inputTokens: 500,
  cacheReadTokens: 0,
  outputTokens: 100,
  costUsd: 0.004,
  unpricedTokens: 0,
  ...patch,
});

test("the total adds every child agent to the task's own per-model usage", () => {
  const total = summarizeTaskTotalCosts({ models: [model()], agents: [agent(0, { requestCount: 3, costUsd: 0.01 }), agent(1), agent(2, { costUsd: 0.001 })] });
  assert.ok(total);
  assert.equal(total!.requestCount, 5);
  assert.equal(total!.subagentRequestCount, 2);
  assert.equal(total!.inputTokens, 2000);
  assert.equal(total!.outputTokens, 600);
  assert.ok(Math.abs((total!.costUsd ?? 0) - 0.015) < 1e-12);
  assert.equal(formatCostSummary(total!), "$0.015");
});

test("a host without per-agent rows, or a task without children, keeps the task's own total", () => {
  const own = summarizeRecordedCosts([model()]);
  assert.equal(summarizeTaskTotalCosts({ models: [model()] })!.costUsd, own.costUsd);
  assert.equal(summarizeTaskTotalCosts({ models: [model()], agents: [agent(0)] })!.subagentRequestCount, 0);
  assert.equal(summarizeTaskTotalCosts({}), null, "no per-model usage, no total");
});

test("unpriced subagent tokens make the total a lower bound; an unpriced task with a priced child shows the child", () => {
  const partial = summarizeTaskTotalCosts({ models: [model()], agents: [agent(1, { costUsd: null, unpricedTokens: 600 })] });
  assert.equal(partial!.unpricedTokens, 600);
  assert.equal(formatCostSummary(partial!), "≥ $0.01");
  const childOnly = summarizeTaskTotalCosts({ models: [model({ costUsd: null, unpricedTokens: 1400 })], agents: [agent(1)] });
  assert.ok(Math.abs((childOnly!.costUsd ?? 0) - 0.004) < 1e-12);
  assert.equal(childOnly!.unpricedTokens, 1400);
});

test("the dialog names the total with agents", () => {
  assert.match((enUS as Record<string, string>)["chat.cost.totalWithAgents"] ?? "", /subagents/);
});
