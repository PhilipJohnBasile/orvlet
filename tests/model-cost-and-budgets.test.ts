import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  computeUsageCostUsd,
  evaluateRunBudget,
  formatCostSummary,
  formatCostUsd,
  formatRunBudgetExceededMessage,
  hasModelPrice,
  parseGoalBudgetFlags,
  summarizeModelCosts,
  summarizeRecordedCosts,
} from "../packages/shared/src/model-cost.ts";
import { modelConfigDataSchema } from "../packages/shared/src/model-config.ts";
import {
  ModelPropertiesConfig,
  clearManualModelConfig,
  extractManualModelConfig,
} from "../packages/provider/src/index.ts";
import { runSqliteSessionMigrations } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/migration-runner.ts";
import {
  queryAppUsage,
  queryDescendantUsageSince,
  querySessionCostSince,
  queryTaskUsage,
  recordModelUsage,
} from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/repositories/usage.ts";
import {
  readSessionTarget,
  setSessionTarget,
} from "../apps/orvlet-cli/packages/adapters/src/storage/session-target.ts";
import { runTasksDatabaseMigrations } from "../packages/services/src/session/tasksDatabase/migrations.ts";
import {
  modelRequestCost,
  modelRequestCostUsd,
} from "../apps/orvlet-cli/packages/core/src/runtime/helpers/model-request-cost.ts";
import { accumulateTurnCost } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/turn-cost.ts";
import {
  RUN_BUDGET_EXCEEDED_CODE,
  enforceRunBudgetsAfterModelStep,
  runBudgetExceededScope,
} from "../apps/orvlet-cli/packages/core/src/runtime/methods/run-budget.ts";
import { formatTurnPerformance } from "../packages/ui/src/v4/turnPerformance.ts";

const close = (actual: number | undefined, expected: number) => {
  assert.ok(actual !== undefined, "expected a cost");
  assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
};

// ── Cost math ────────────────────────────────────────────────────────────────

test("a model without a price has no cost, never zero", () => {
  assert.equal(hasModelPrice(undefined), false);
  assert.equal(hasModelPrice({}), false);
  assert.equal(computeUsageCostUsd({ inputTokens: 1000, outputTokens: 10 }, undefined), undefined);
  assert.equal(computeUsageCostUsd({ inputTokens: 1000, outputTokens: 10 }, {}), undefined);
  assert.equal(formatCostUsd(undefined), "—");
});

test("cost is tokens times price per million, with cached tokens at the cached price", () => {
  const price = { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3 };
  // 10,000 prompt tokens of which 8,000 cached, 500 output tokens.
  close(
    computeUsageCostUsd({ inputTokens: 10_000, cachedInputTokens: 8_000, outputTokens: 500 }, price),
    (2_000 * 3 + 8_000 * 0.3 + 500 * 15) / 1_000_000,
  );
});

test("cached tokens use the input price when no cached price is set; empty fields cost nothing", () => {
  close(
    computeUsageCostUsd(
      { inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 0 },
      { inputPerMillion: 2 },
    ),
    2,
  );
  close(
    computeUsageCostUsd({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, { outputPerMillion: 4 }),
    4,
  );
  // Cached tokens above the prompt count are clamped, never negative.
  close(
    computeUsageCostUsd(
      { inputTokens: 100, cachedInputTokens: 500, outputTokens: 0 },
      { inputPerMillion: 10, cachedInputPerMillion: 1 },
    ),
    (100 * 1) / 1_000_000,
  );
});

test("mixed-model tasks sum priced models and mark the total as a lower bound", () => {
  const summary = summarizeModelCosts([
    { providerId: "cloud", modelId: "big", inputTokens: 1_000_000, outputTokens: 0, price: { inputPerMillion: 1 } },
    { providerId: "cloud", modelId: "big", inputTokens: 0, outputTokens: 1_000_000, price: { outputPerMillion: 2 } },
    { providerId: "local", modelId: "small", inputTokens: 5_000, outputTokens: 1_000 },
  ]);
  assert.equal(summary.lines.length, 2);
  const big = summary.lines.find((line) => line.modelId === "big");
  assert.equal(big?.requestCount, 2);
  close(big?.costUsd, 3);
  assert.equal(summary.lines.find((line) => line.modelId === "small")?.costUsd, undefined);
  close(summary.costUsd, 3);
  assert.equal(summary.unpricedTokens, 6_000);
  assert.equal(formatCostSummary(summary), "≥ $3.00");
  assert.equal(
    formatCostSummary(summarizeModelCosts([{ modelId: "x", inputTokens: 5, outputTokens: 5 }])),
    "—",
  );
});

test("a model priced for some requests keeps its unpriced requests' tokens as unpriced", () => {
  const summary = summarizeModelCosts([
    { modelId: "m", inputTokens: 1_000_000, outputTokens: 0, price: { inputPerMillion: 1 } },
    { modelId: "m", inputTokens: 700, outputTokens: 300 },
    { modelId: "m", inputTokens: 1_000_000, outputTokens: 0, price: { inputPerMillion: 1 } },
  ]);
  assert.equal(summary.lines.length, 1);
  close(summary.lines[0]?.costUsd, 2);
  assert.equal(summary.lines[0]?.unpricedTokens, 1_000);
  assert.equal(summary.unpricedTokens, 1_000);
  assert.equal(formatCostSummary(summary), "≥ $2.00");
});

test("recorded per-model costs summarize the same way", () => {
  const summary = summarizeRecordedCosts([
    { modelId: "a", requestCount: 2, inputTokens: 100, cacheReadTokens: 40, outputTokens: 10, costUsd: 0.5, unpricedTokens: 0 },
    { modelId: "b", requestCount: 1, inputTokens: 50, cacheReadTokens: 0, outputTokens: 5, costUsd: null, unpricedTokens: 55 },
  ]);
  close(summary.costUsd, 0.5);
  assert.equal(summary.unpricedTokens, 55);
  assert.equal(summary.requestCount, 3);
  assert.equal(summary.cachedInputTokens, 40);
  assert.equal(summary.totalTokens, 165);
});

test("costs format in US dollars with small amounts kept visible", () => {
  assert.equal(formatCostUsd(0), "$0.00");
  assert.equal(formatCostUsd(0.0123456), "$0.0123");
  assert.equal(formatCostUsd(12.345), "$12.345");
  assert.equal(formatCostUsd(1234.567), "$1,234.57");
  assert.equal(formatCostUsd(0.5, { partial: true }), "≥ $0.50");
});

// ── Budgets ──────────────────────────────────────────────────────────────────

test("a budget is reached by tokens or by priced cost only", () => {
  assert.equal(evaluateRunBudget(undefined, { totalTokens: 10, costUsd: 1 }), undefined);
  assert.deepEqual(evaluateRunBudget({ tokenBudget: 100 }, { totalTokens: 100, costUsd: undefined }), {
    kind: "tokens",
    used: 100,
    limit: 100,
  });
  assert.equal(evaluateRunBudget({ costBudgetUsd: 1 }, { totalTokens: 1e9, costUsd: undefined }), undefined);
  assert.equal(evaluateRunBudget({ costBudgetUsd: 1 }, { totalTokens: 0, costUsd: 0.99 }), undefined);
  const exceeded = evaluateRunBudget({ costBudgetUsd: 1 }, { totalTokens: 0, costUsd: 1.0001 });
  assert.equal(exceeded?.kind, "cost");
  assert.equal(
    formatRunBudgetExceededMessage({ kind: "tokens", used: 201_234, limit: 200_000 }),
    "Stopped: token budget reached (201,234 of 200,000 tokens).",
  );
  assert.equal(
    formatRunBudgetExceededMessage({ kind: "cost", used: 2.5012, limit: 2.5 }),
    "Stopped: cost budget reached ($2.5012 of $2.50).",
  );
});

test("goal budget flags are read before the objective", () => {
  assert.deepEqual(parseGoalBudgetFlags("Fix the tests"), { ok: true, objective: "Fix the tests" });
  assert.deepEqual(parseGoalBudgetFlags("--tokens 200k --cost $2.50 Fix the tests"), {
    ok: true,
    objective: "Fix the tests",
    tokenBudget: 200_000,
    costBudgetUsd: 2.5,
  });
  assert.deepEqual(parseGoalBudgetFlags("--cost=0.75 ship it"), {
    ok: true,
    objective: "ship it",
    costBudgetUsd: 0.75,
  });
  assert.deepEqual(parseGoalBudgetFlags("--tokens 1.5m go"), {
    ok: true,
    objective: "go",
    tokenBudget: 1_500_000,
  });
  // Flags inside the objective are part of the objective.
  assert.deepEqual(parseGoalBudgetFlags("explain --tokens usage"), {
    ok: true,
    objective: "explain --tokens usage",
  });
  assert.equal(parseGoalBudgetFlags("--tokens lots go").ok, false);
  assert.equal(parseGoalBudgetFlags("--cost -1 go").ok, false);
  assert.equal(parseGoalBudgetFlags("--tokens 10k").ok, false);
});

// ── Configuration ────────────────────────────────────────────────────────────

test("model configurations parse with and without a price", () => {
  const withoutPrice = { enabled: true, properties: { contextWindow: 32_768, promptProfile: "compact" } };
  assert.deepEqual(modelConfigDataSchema.parse(withoutPrice), withoutPrice);
  const withPrice = {
    properties: { price: { inputPerMillion: 0.2, outputPerMillion: 0.6, cachedInputPerMillion: 0.05 } },
  };
  assert.deepEqual(modelConfigDataSchema.parse(withPrice), withPrice);
  assert.equal(modelConfigDataSchema.safeParse({ properties: { price: { inputPerMillion: -1 } } }).success, false);
  assert.equal(modelConfigDataSchema.safeParse({ properties: { price: { perToken: 1 } } }).success, false);
});

test("the price is a manual leaf: kept by extraction, removed by restore, replaced whole by overlay", () => {
  const personal = {
    enabled: true,
    properties: {
      contextWindow: 8192,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
      inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
      price: { inputPerMillion: 1, outputPerMillion: 2 },
    },
    optionSpecs: {
      reasoningLevel: { values: ["default"], map: "{}" },
      maxOutputTokens: { max: 1024 },
    },
  };
  assert.deepEqual(extractManualModelConfig(personal).properties.price, {
    inputPerMillion: 1,
    outputPerMillion: 2,
  });
  assert.equal(clearManualModelConfig(personal).properties?.price, undefined);
  const recommended = new ModelPropertiesConfig({ contextWindow: 8192 });
  const overlaid = recommended.overlay(new ModelPropertiesConfig({ price: { outputPerMillion: 5 } }));
  assert.deepEqual(overlaid.toJSON().price, { outputPerMillion: 5 });
  assert.equal(recommended.toJSON().price, undefined);
});

// ── Recording and querying ───────────────────────────────────────────────────

test("the runtime prices a request with the serving model's price", () => {
  const model = {
    providerId: "llama",
    modelId: "qwen",
    properties: { price: { inputPerMillion: 1, outputPerMillion: 2, cachedInputPerMillion: 0.5 } },
  } as never;
  // AI SDK usage: inputTokens already includes cache reads.
  close(
    modelRequestCostUsd(model, { inputTokens: 1_000, cacheReadTokens: 400, outputTokens: 100 }),
    (600 * 1 + 400 * 0.5 + 100 * 2) / 1_000_000,
  );
  assert.deepEqual(modelRequestCost({ providerId: "p", modelId: "m", properties: {} } as never, { inputTokens: 5 }), {
    providerId: "p",
    modelId: "m",
  });
});

test("turn cost folds priced requests and counts tokens of unpriced ones", () => {
  let cost = accumulateTurnCost(undefined, { usage: { inputTokens: 10, outputTokens: 5 } } as never);
  assert.equal(cost, undefined, "old events without cost leave no cost");
  cost = accumulateTurnCost(cost, {
    cost: { providerId: "p", modelId: "m", costUsd: 0.01 },
    usage: { inputTokens: 10, outputTokens: 5 },
  } as never);
  cost = accumulateTurnCost(cost, {
    cost: { providerId: "l", modelId: "free" },
    usage: { inputTokens: 100, outputTokens: 20 },
  } as never);
  assert.deepEqual(cost, { costUsd: 0.01, unpricedTokens: 120 });
  assert.equal(formatTurnPerformance(undefined, cost)?.summary, "≥ $0.01");
  assert.equal(formatTurnPerformance(undefined, { unpricedTokens: 5 }), null);
  const withSpeed = formatTurnPerformance(
    { modelRequestCount: 1, outputTokens: 11, decodeTokens: 10, decodeMs: 1000 },
    { costUsd: 0.0042, unpricedTokens: 0 },
  );
  assert.equal(withSpeed?.summary, "10.0 tok/s · $0.0042");
  assert.match(withSpeed?.detail ?? "", /Cost \$0\.0042$/);
});

function usageDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  runSqliteSessionMigrations(db, ":memory:");
  for (const [id, directory] of [
    ["s1", "/Users/someone/app"],
    ["s2", "/Users/someone/site"],
  ]) {
    db.prepare(
      `insert into session (id, project_id, slug, directory, title, version, time_created, time_updated)
       values (?, ?, ?, ?, 't', '1', 1, 1)`,
    ).run(id, `project-${id}`, id, directory);
  }
  return db;
}

async function record(
  db: DatabaseSync,
  id: string,
  sessionID: string,
  modelId: string,
  tokens: { input: number; cached?: number; output: number },
  costUsd: number | undefined,
  startedAt = Date.now(),
) {
  await recordModelUsage(db, {
    id,
    logicalRequestId: id,
    sessionID: sessionID as never,
    querySource: "main_turn",
    providerId: modelId === "free" ? "local" : "cloud",
    modelId,
    status: "completed",
    startedAt,
    inputTokens: tokens.input,
    cacheReadInputTokens: tokens.cached ?? 0,
    outputTokens: tokens.output,
    ...(costUsd === undefined ? {} : { costUsd }),
  });
}

test("usage records keep the request cost and report it by task, model and project", async () => {
  const db = usageDatabase();
  try {
    await record(db, "r1", "s1", "big", { input: 1_000, cached: 600, output: 100 }, 0.002);
    await record(db, "r2", "s1", "big", { input: 2_000, output: 50 }, 0.003);
    await record(db, "r3", "s1", "free", { input: 500, output: 20 }, undefined);
    await record(db, "r4", "s2", "big", { input: 10, output: 1 }, 0.0001);

    const task = await queryTaskUsage(db, { sessionID: "s1" as never });
    const big = task.models.find((row) => row.modelId === "big");
    assert.equal(big?.requestCount, 2);
    assert.equal(big?.inputTokens, 3_000);
    assert.equal(big?.cacheReadTokens, 600);
    close(big?.costUsd ?? undefined, 0.005);
    assert.equal(big?.unpricedTokens, 0);
    const free = task.models.find((row) => row.modelId === "free");
    assert.equal(free?.costUsd, null);
    assert.equal(free?.unpricedTokens, 520);

    const app = await queryAppUsage(db, { since: 0, until: Date.now() + 1000, tzOffsetMs: 0 });
    close(app.totals.costUsd ?? undefined, 0.0051);
    assert.equal(app.totals.unpricedTokens, 520);
    const projects = Object.fromEntries(app.projects.map((row) => [row.directory, row]));
    close(projects["/Users/someone/app"]?.costUsd ?? undefined, 0.005);
    assert.equal(projects["/Users/someone/app"]?.unpricedTokens, 520);
    close(projects["/Users/someone/site"]?.costUsd ?? undefined, 0.0001);

    close((await querySessionCostSince(db, { sessionID: "s1", since: 0 })) ?? undefined, 0.005);
    assert.equal(await querySessionCostSince(db, { sessionID: "s1", since: Date.now() + 60_000 }), null);
  } finally {
    db.close();
  }
});

test("a goal keeps its cost budget; goals without one read unchanged", () => {
  const db = usageDatabase();
  try {
    setSessionTarget(db, { objective: "plain", sessionID: "s1" as never, status: "active" });
    assert.equal(readSessionTarget(db, { sessionID: "s1" as never })?.costBudgetUsd, undefined);
    const goal = setSessionTarget(db, {
      objective: "budgeted",
      sessionID: "s1" as never,
      status: "active",
      tokenBudget: 5_000,
      costBudgetUsd: 1.25,
    });
    assert.equal(goal.tokenBudget, 5_000);
    assert.equal(goal.costBudgetUsd, 1.25);
  } finally {
    db.close();
  }
});

test("the tasks database gains a nullable automation run budget column", () => {
  const db = new DatabaseSync(":memory:");
  try {
    runTasksDatabaseMigrations(db);
    const columns = db.prepare("PRAGMA table_info(automations)").all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "run_budget"));
    // Idempotent: a second run applies nothing new.
    runTasksDatabaseMigrations(db);
  } finally {
    db.close();
  }
});

// ── Runtime enforcement ──────────────────────────────────────────────────────

function fakeRuntime(costSinceGoal: number | null, automations: unknown[] = []) {
  return {
    config: {},
    sessionId: "s1",
    logger: undefined,
    sessionStore: { querySessionCostSince: async () => costSinceGoal },
    automationPort: { list: async () => automations },
  } as never;
}

function loopState(overrides: Record<string, unknown>) {
  return { tokenCount: 0, turnTraceContext: {}, ...overrides } as never;
}

const activeGoal = (budget: { tokenBudget?: number; costBudgetUsd?: number }, tokensUsed = 0) => ({
  status: "active",
  tokenBudget: budget.tokenBudget ?? null,
  ...(budget.costBudgetUsd === undefined ? {} : { costBudgetUsd: budget.costBudgetUsd }),
  tokensUsed,
  time: { created: 1, updated: 1 },
});

test("a goal turn stops once accounted plus running tokens reach the token budget", async () => {
  await enforceRunBudgetsAfterModelStep(
    fakeRuntime(null),
    loopState({ tokenCount: 400, budgetTarget: activeGoal({ tokenBudget: 1_000 }, 500) }),
    undefined,
  );
  await assert.rejects(
    enforceRunBudgetsAfterModelStep(
      fakeRuntime(null),
      loopState({ tokenCount: 500, budgetTarget: activeGoal({ tokenBudget: 1_000 }, 500) }),
      undefined,
    ),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, RUN_BUDGET_EXCEEDED_CODE);
      assert.equal(runBudgetExceededScope(error), "goal");
      assert.equal(
        (error as Error).message,
        "Stopped: token budget reached (1,000 of 1,000 tokens).",
      );
      return true;
    },
  );
});

test("a goal cost budget counts the session's priced requests since the goal was set", async () => {
  await enforceRunBudgetsAfterModelStep(
    fakeRuntime(0.4),
    loopState({ budgetTarget: activeGoal({ costBudgetUsd: 0.5 }) }),
    0.1,
  );
  await assert.rejects(
    enforceRunBudgetsAfterModelStep(
      fakeRuntime(0.5),
      loopState({ budgetTarget: activeGoal({ costBudgetUsd: 0.5 }) }),
      0.1,
    ),
    /cost budget reached/,
  );
  // Unpriced usage never counts toward a cost budget.
  await enforceRunBudgetsAfterModelStep(
    fakeRuntime(null),
    loopState({ tokenCount: 1e9, budgetTarget: activeGoal({ costBudgetUsd: 0.5 }) }),
    undefined,
  );
});

test("an automation run stops at its own budget, read once per turn", async () => {
  let lists = 0;
  const runtime = {
    ...(fakeRuntime(null) as object),
    automationPort: {
      list: async () => {
        lists += 1;
        return [{ automationId: "automation-1", budget: { costBudgetUsd: 0.02 } }];
      },
    },
  } as never;
  const state = loopState({ automationId: "automation-1" }) as { turnCostUsd?: number };
  await enforceRunBudgetsAfterModelStep(runtime, state as never, 0.01);
  await assert.rejects(enforceRunBudgetsAfterModelStep(runtime, state as never, 0.01), (error) => {
    assert.equal(runBudgetExceededScope(error), "automation");
    return true;
  });
  assert.equal(lists, 1);
  close(state.turnCostUsd, 0.02);
  // An automation without a budget is unlimited.
  await enforceRunBudgetsAfterModelStep(
    fakeRuntime(null, [{ automationId: "automation-2" }]),
    loopState({ automationId: "automation-2", tokenCount: 1e9 }),
    100,
  );
});

test("a priced request that reports no tokens has an unknown cost, never $0", async () => {
  const priced = {
    providerId: "cloud",
    modelId: "big",
    properties: { price: { inputPerMillion: 1, outputPerMillion: 2 } },
  } as never;
  assert.equal(modelRequestCostUsd(priced, {}), undefined);
  assert.equal(modelRequestCostUsd(priced, { inputTokens: 0, outputTokens: 0 }), undefined);
  await assert.rejects(
    enforceRunBudgetsAfterModelStep(
      fakeRuntime(null),
      loopState({ budgetTarget: activeGoal({ costBudgetUsd: 0.5 }) }),
      undefined,
      { costUnknown: true },
    ),
    /cost budget cannot be checked/,
  );
  // A token-only goal is unaffected by an unknown cost.
  await enforceRunBudgetsAfterModelStep(
    fakeRuntime(null),
    loopState({ budgetTarget: activeGoal({ tokenBudget: 1_000 }) }),
    undefined,
    { costUnknown: true },
  );
});

test("an automation budget that cannot be read stops the run instead of running unlimited", async () => {
  const runtime = {
    ...(fakeRuntime(null) as object),
    automationPort: {
      list: async () => {
        throw new Error("The agent did not confirm budget support in time.");
      },
    },
  } as never;
  await assert.rejects(
    enforceRunBudgetsAfterModelStep(runtime, loopState({ automationId: "automation-1" }), 0.01),
    (error) => {
      assert.equal(runBudgetExceededScope(error), "automation");
      assert.match((error as Error).message, /budget could not be read/);
      return true;
    },
  );
});

test("subagent and workflow actor usage counts toward the parent's goal and automation budgets", async () => {
  const db = usageDatabase();
  try {
    db.prepare(
      "insert into session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) values (?, 'p', ?, ?, '/w', 't', '1', 0, 0)",
    ).run("child-1", "s1", "child-1");
    db.prepare(
      "insert into session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) values (?, 'p', ?, ?, '/w', 't', '1', 0, 0)",
    ).run("grandchild-1", "child-1", "grandchild-1");
    await record(db, "c1", "child-1", "big", { input: 300, output: 100 }, 0.3);
    await record(db, "g1", "grandchild-1", "big", { input: 50, output: 50 }, 0.1);
    await record(db, "m1", "s1", "big", { input: 1, output: 1 }, 0.05);
    const children = await queryDescendantUsageSince(db, { sessionID: "s1", since: 0 });
    assert.equal(children.totalTokens, 500);
    close(children.costUsd ?? undefined, 0.4);

    const runtime = {
      config: {},
      sessionId: "s1",
      logger: undefined,
      sessionStore: {
        querySessionCostSince: async () => 0.05,
        queryDescendantUsageSince: async () => children,
      },
      automationPort: {
        list: async () => [{ automationId: "a1", budget: { tokenBudget: 600 } }],
      },
    } as never;
    await assert.rejects(
      enforceRunBudgetsAfterModelStep(
        runtime,
        loopState({ budgetTarget: activeGoal({ costBudgetUsd: 0.4 }) }),
        0.05,
      ),
      /cost budget reached/,
    );
    await assert.rejects(
      enforceRunBudgetsAfterModelStep(runtime, loopState({ automationId: "a1", tokenCount: 100 }), 0.05),
      /token budget reached/,
    );
  } finally {
    db.close();
  }
});

// ── Wire compatibility ───────────────────────────────────────────────────────

test("task usage results validate with and without the per-model breakdown", async () => {
  const { v4ConversationUsageResultSchema } = await import(
    "../packages/shared/src/orvlet-protocol-v4/transport.ts"
  );
  const { orvletTaskTokenUsageResultSchema } = await import(
    "../packages/shared/src/orvlet-protocol/index.ts"
  );
  const old = {
    sessionId: "s1",
    totalTokens: 10,
    inputTokens: 8,
    outputTokens: 2,
    reasoningTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    modelRequestCount: 1,
    modelErrorCount: 0,
    inputBaselineBySource: {},
  };
  const withModels = {
    ...old,
    models: [
      {
        providerId: "llama-cpp",
        modelId: "m",
        requestCount: 1,
        inputTokens: 8,
        cacheReadTokens: 4,
        outputTokens: 2,
        costUsd: 0.0001,
        unpricedTokens: 0,
      },
      {
        providerId: "local",
        modelId: "free",
        requestCount: 1,
        inputTokens: 1,
        cacheReadTokens: 0,
        outputTokens: 1,
        costUsd: null,
        unpricedTokens: 2,
      },
    ],
  };
  for (const schema of [v4ConversationUsageResultSchema, orvletTaskTokenUsageResultSchema]) {
    assert.deepEqual(schema.parse(old), old);
    assert.deepEqual(schema.parse(withModels), withModels);
  }
});
