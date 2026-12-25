// specs/task-loops.md "Budget": a loop's token budget reads cumulative recorded usage. The desktop
// repair run (tests/fixtures/row1456-desktop-repair-paths.ts) found five turns of ~400 tokens never
// used up a 300-token budget, because the top-level totalTokens is the latest context.
import assert from "node:assert/strict";
import test from "node:test";
import { usageFromResult } from "../src/taskLoops/taskLoopService.js";

const model = (inputTokens: number, outputTokens: number, costUsd: number | null = null) => ({
  providerId: "fixture", modelId: "m", requestCount: 1, inputTokens, cacheReadTokens: 0, outputTokens, costUsd, unpricedTokens: 0,
});
const result = (totalTokens: number, models?: ReturnType<typeof model>[]) => ({
  sessionId: "s", totalTokens, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0,
  modelRequestCount: 0, modelErrorCount: 0, inputBaselineBySource: {}, ...(models ? { models } : {}),
}) as never;

test("token usage grows with every recorded request even when the latest context stays the same", () => {
  const first = usageFromResult(result(405, [model(400, 5)]));
  const second = usageFromResult(result(410, [model(800, 10)]));
  assert.equal(first.tokens, 405);
  assert.equal(second.tokens - first.tokens, 405, "the second turn spent its own tokens");
});

test("subagent usage counts toward the loop budget", () => {
  const agent = (sessionId: string, depth: number, inputTokens: number, outputTokens: number, costUsd: number | null) => ({
    sessionId, parentSessionId: depth ? "root" : null, depth, agentType: depth ? "general-purpose" : "", requestCount: 1,
    inputTokens, cacheReadTokens: 0, outputTokens, costUsd, unpricedTokens: 0 });
  const usage = usageFromResult({ ...(result(1, [model(100, 5)]) as object),
    agents: [agent("root", 0, 100, 5, 0.1), agent("child", 1, 900, 40, 0.2), agent("grandchild", 2, 50, 5, null)] } as never);
  assert.equal(usage.tokens, 1_100);
  assert.ok(Math.abs((usage.costUsd ?? 0) - 0.3) < 1e-9);
});

test("cost sums priced models; an older Host without models falls back to totalTokens", () => {
  assert.deepEqual(usageFromResult(result(1, [model(10, 1, 0.5), model(20, 2, null), model(1, 1, 0.25)])), { tokens: 35, costUsd: 0.75 });
  assert.deepEqual(usageFromResult(result(123)), { tokens: 123, costUsd: null });
});
