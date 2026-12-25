import assert from "node:assert/strict";
import test from "node:test";
import type { AiRunRecord } from "../src/ai-participants.ts";
import { evaluateAiBudget, summarizeAiUsage } from "../src/ai-usage.ts";

const run = (id: string, aiId: string, usage?: number, endedAt = 2000): AiRunRecord => ({
  version: 1,
  runId: id,
  turnNumber: 0,
  ai: { runner: aiId === "orvlet" ? "orvlet" : "external", id: aiId, integration: aiId, title: aiId.toUpperCase(), location: "local" },
  workspaceKey: "w",
  cwd: "/w",
  status: "completed",
  startedAt: 1000,
  endedAt,
  ...(usage === undefined ? {} : { usage: { inputTokens: usage / 2, outputTokens: usage / 2, totalTokens: usage } }),
});

test("per-AI and total usage; an AI with no usage is unknown, not zero", () => {
  const summary = summarizeAiUsage(
    [{ run: run("a", "orvlet", 100), costUsd: 0.5 }, { run: run("b", "orvlet", 50), costUsd: 0.25 }, { run: run("c", "codex") }],
    5000,
  );
  const orvlet = summary.perAi.find((line) => line.aiId === "orvlet")!;
  const codex = summary.perAi.find((line) => line.aiId === "codex")!;
  assert.equal(orvlet.totalTokens, 150);
  assert.equal(orvlet.costUsd, 0.75);
  assert.equal(orvlet.usage, "known");
  assert.equal(codex.totalTokens, undefined);
  assert.equal(codex.costUsd, undefined);
  assert.equal(codex.usage, "unknown");
  assert.equal(summary.total.totalTokens, 150);
  assert.equal(summary.total.unknownRuns, 1);
  assert.equal(summary.total.durationMs, 3000);
});

test("a running run counts its time up to now; mixed usage is partial", () => {
  const running = { ...run("r", "x", 10), endedAt: undefined, status: "running" as const };
  const summary = summarizeAiUsage([{ run: running }, { run: run("s", "x") }], 4000);
  assert.equal(summary.perAi[0]!.durationMs, 3000 + 1000);
  assert.equal(summary.perAi[0]!.usage, "partial");
});

test("budget spans every AI, stops with a reason, and never treats unknown as zero", () => {
  const summary = summarizeAiUsage([{ run: run("a", "orvlet", 100) }, { run: run("b", "codex", 60) }], 5000);
  const reached = evaluateAiBudget(summary, { maxTotalTokens: 150 });
  assert.equal(reached.state, "reached");
  assert.match((reached as { reason: string }).reason, /across all AIs/);
  assert.equal(evaluateAiBudget(summary, { maxTotalTokens: 1000 }).state, "ok");
  const unknown = summarizeAiUsage([{ run: run("a", "orvlet", 100) }, { run: run("b", "codex") }], 5000);
  const status = evaluateAiBudget(unknown, { maxTotalTokens: 1000 });
  assert.equal(status.state, "unverifiable");
  assert.match((status as { reason: string }).reason, /CODEX reported no usage/);
  assert.equal(evaluateAiBudget(unknown, { maxCostUsd: 1 }).state, "unverifiable");
});
