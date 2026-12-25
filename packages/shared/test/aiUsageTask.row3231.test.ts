// Run with: pnpm exec tsx --test packages/shared/test/aiUsageTask.row3231.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { AiRunRecord } from "../src/ai-participants.ts";
import { buildTaskAiUsage, evaluateTaskAiBudget } from "../src/ai-usage.ts";

const run = (id: string, aiId: string, title: string, usage?: { totalTokens: number }): AiRunRecord =>
  ({
    version: 1,
    runId: id,
    turnNumber: 1,
    ai: { runner: aiId === "orvlet" ? "orvlet" : "external", id: aiId, integration: aiId, title, location: aiId === "orvlet" ? "local" : "agent" },
    workspaceKey: "w",
    cwd: "/w",
    status: "completed",
    startedAt: 1000,
    endedAt: 3000,
    ...(usage ? { usage: { inputTokens: usage.totalTokens, outputTokens: 0, totalTokens: usage.totalTokens } } : {}),
  }) as AiRunRecord;

test("one total and one line per AI; an AI that reported nothing is unknown, never zero; children are one line", () => {
  const view = buildTaskAiUsage(
    [run("r1", "orvlet", "Orvlet", { totalTokens: 500 }), run("r2", "fake", "Fake Agent")],
    { models: [{ costUsd: 0.25 }], agents: [{ depth: 1, inputTokens: 100, outputTokens: 50, costUsd: 0.05 }] },
    10_000,
  )!;
  const fake = view.perAi.find((line) => line.aiId === "fake")!;
  assert.equal(fake.totalTokens, null);
  assert.equal(fake.usage, "unknown");
  assert.equal(fake.costUsd, null);
  const kids = view.perAi.find((line) => line.aiId === "subagents")!;
  assert.equal(kids.totalTokens, 150);
  assert.equal(view.total.totalTokens, 650);
  assert.ok(Math.abs((view.total.costUsd ?? 0) - 0.3) < 1e-9);
  assert.equal(view.total.unknownRuns, 1);
});

test("a budget spans every AI and child; unknown usage is not satisfied or zero", () => {
  const view = buildTaskAiUsage([run("r1", "orvlet", "Orvlet", { totalTokens: 500 }), run("r2", "fake", "Fake Agent")], { models: [], agents: [{ depth: 1, inputTokens: 600, outputTokens: 0, costUsd: null }] }, 10_000)!;
  assert.equal(evaluateTaskAiBudget(view, { maxTotalTokens: 1_000 }).state, "reached");
  const status = evaluateTaskAiBudget(view, { maxTotalTokens: 5_000 });
  assert.equal(status.state, "unverifiable");
  assert.match(("reason" in status && status.reason) || "", /Fake Agent reported no usage/u);
  assert.equal(evaluateTaskAiBudget(view, { maxDurationMs: 1_000 }).state, "reached");
  assert.equal(evaluateTaskAiBudget(view, {}).state, "ok");
});

test("row3222: Engine, Apple and identically named cloud models retain separate usage and exact-pair costs", () => {
  const modelRun = (id: string, providerId: string, modelId: string, tokens?: number) => {
    const value = run(id, "orvlet", "Orvlet", tokens === undefined ? undefined : { totalTokens: tokens });
    return { ...value, ai: { ...value.ai, providerId, modelId } };
  };
  const runs = [
    modelRun("engine-first", "engine", "same", 100),
    modelRun("apple", "apple", "foundation", 20),
    modelRun("cloud", "cloud", "same"),
    modelRun("engine-resumed", "engine", "same", 40),
    run("pi", "installed-pi", "Installed Pi", { totalTokens: 30 }),
  ];
  const view = buildTaskAiUsage(runs, { models: [
    { providerId: "engine", modelId: "same", costUsd: 0 },
    { providerId: "apple", modelId: "foundation", costUsd: 0 },
    { providerId: "cloud", modelId: "same", costUsd: 0.5 },
  ] }, 10_000)!;
  assert.equal(view.perAi.length, 4);
  const engine = view.perAi.find(line => line.title === "same (engine)")!;
  const cloud = view.perAi.find(line => line.title === "same (cloud)")!;
  assert.equal(engine.totalTokens, 140);
  assert.equal(engine.runs, 2);
  assert.equal(engine.costUsd, 0);
  assert.equal(cloud.totalTokens, null);
  assert.equal(cloud.usage, "unknown");
  assert.equal(cloud.costUsd, 0.5);
  assert.equal(view.total.totalTokens, 190);
  assert.equal(view.total.costUsd, 0.5);
  assert.equal(evaluateTaskAiBudget(view, { maxTotalTokens: 190 }).state, "reached");
  assert.equal(evaluateTaskAiBudget(view, { maxTotalTokens: 191 }).state, "unverifiable");
  assert.ok(runs.every(value => value.ai.id === "orvlet" || value.ai.id === "installed-pi"), "projection never rewrites persisted identity");
});

test("row3222: missing legacy provider identity cannot absorb identified model costs", () => {
  const identified = run("known", "orvlet", "Orvlet", { totalTokens: 10 });
  identified.ai = { ...identified.ai, providerId: "engine", modelId: "model" };
  const view = buildTaskAiUsage([run("legacy", "orvlet", "Orvlet"), identified], {
    models: [{ providerId: "engine", modelId: "model", costUsd: 0.25 }],
  }, 10_000)!;
  assert.equal(view.perAi.find(line => line.aiId === "orvlet")!.costUsd, null);
  assert.equal(view.total.costUsd, 0.25);
  assert.equal(view.total.unknownRuns, 1);
});


test("row3222: costs without a matching run still count toward the task budget", () => {
  const known = run("known", "orvlet", "Orvlet", { totalTokens: 10 });
  known.ai = { ...known.ai, providerId: "engine", modelId: "model" };
  const view = buildTaskAiUsage([known], { models: [
    { providerId: "engine", modelId: "model", costUsd: 0.25 },
    { providerId: "auxiliary", modelId: "title-model", costUsd: 0.75 },
  ] }, 10_000)!;
  assert.equal(view.perAi[0]!.costUsd, 0.25);
  assert.equal(view.total.costUsd, 1);
  assert.equal(evaluateTaskAiBudget(view, { maxCostUsd: 1 }).state, "reached");
});

test("row3222: descendant AI records replace only their own aggregate rows without double counting", () => {
  const local = { ...run("local", "orvlet", "Orvlet", { totalTokens: 70 }), ai: { ...run("unused", "orvlet", "Orvlet").ai, providerId: "engine", modelId: "local" } };
  const usage = {
    models: [],
    agents: [
      { sessionId: "child", depth: 1, inputTokens: 70, outputTokens: 0, costUsd: 0.2 },
      { sessionId: "legacy", depth: 2, inputTokens: 5, outputTokens: 5, costUsd: 0.1 },
    ],
    descendantAiUsage: [
      { sessionId: "child", runs: [local], models: [{ providerId: "engine", modelId: "local", costUsd: 0.2 }] },
      { sessionId: "external", runs: [run("ext", "claude-instance", "Claude instance")], models: [] },
    ],
  };
  const view = buildTaskAiUsage([run("parent", "pi-instance", "Pi", { totalTokens: 20 })], usage, 10_000)!;
  assert.deepEqual(view.perAi.map(line => line.aiId).sort(), ['pi-instance', 'claude-instance', 'model:["engine","local"]', 'subagents'].sort());
  assert.equal(view.total.totalTokens, 100);
  assert.equal(view.total.unknownRuns, 1);
  assert.ok(Math.abs(view.total.costUsd! - 0.3) < 1e-9);
  assert.equal(view.perAi.find(line => line.aiId === "claude-instance")?.totalTokens, null);
});

test("row3222: forked historical run identities count once across the descendant tree", () => {
  const original = run("same-historical-run", "pi", "Pi", { totalTokens: 20 });
  const view = buildTaskAiUsage([original], { models: [], descendantAiUsage: [
    { sessionId: "fork", models: [], runs: [structuredClone(original), run("new-fork-run", "third", "Third", { totalTokens: 5 })] },
  ] }, 10_000)!;
  assert.equal(view.total.totalTokens, 25);
  assert.equal(view.perAi.find(line => line.aiId === "pi")?.runs, 1);
});
