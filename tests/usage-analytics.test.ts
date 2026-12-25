// Local usage analytics (specs/model-cost-and-budgets.md "Tool activity and top tasks"): the
// aggregation that Settings → Usage reads through v4/usage/stats, over a migrated in-memory
// session store with recorded model and tool usage.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runSqliteSessionMigrations } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/migration-runner.ts";
import {
  APP_USAGE_TOP_TASK_LIMIT,
  queryAppUsage,
  recordModelUsage,
  upsertToolUsage,
} from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/repositories/usage.ts";
import { buildAppUsageSnapshot } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/usage-stats-builder.ts";
import { appUsageSnapshotSchema } from "../packages/shared/src/usage-stats.ts";

const DAY = 86_400_000;
// Noon UTC today, so fixture rows stay inside the product's 30-day usage retention: a fixed
// calendar date here silently expires once real time passes it by the retention window.
const NOW = Math.floor(Date.now() / DAY) * DAY + 12 * 3_600_000;
const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  runSqliteSessionMigrations(db, ":memory:");
  return db;
}

function session(db: DatabaseSync, id: string, title: string, parent: string | null = null, directory = "/Users/someone/app") {
  db.prepare(
    `insert into session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated)
     values (?, 'p', ?, ?, ?, ?, '1', 1, 1)`,
  ).run(id, parent, id, directory, title);
}

let requestCounter = 0;
async function request(db: DatabaseSync, sessionID: string, modelId: string, input: number, output: number, startedAt: number, costUsd?: number) {
  requestCounter += 1;
  await recordModelUsage(db, {
    id: `r${requestCounter}`,
    logicalRequestId: `r${requestCounter}`,
    sessionID: sessionID as never,
    querySource: "main_turn",
    providerId: "local",
    modelId,
    status: "completed",
    startedAt,
    inputTokens: input,
    outputTokens: output,
    ...(costUsd === undefined ? {} : { costUsd }),
  });
}

async function tool(db: DatabaseSync, sessionID: string, toolName: string, status: "completed" | "error", durationMs: number, startedAt: number) {
  requestCounter += 1;
  await upsertToolUsage(db, {
    id: `t${requestCounter}`,
    sessionID: sessionID as never,
    toolName,
    toolCallID: `c${requestCounter}`,
    status,
    startedAt,
    completedAt: startedAt + durationMs,
    durationMs,
  });
}

test("top tasks fold child sessions into their top-level task, busiest first", async () => {
  const db = database();
  try {
    session(db, "a", "Refactor parser");
    session(db, "a-child", "Explore subagent", "a");
    session(db, "a-grandchild", "Nested actor", "a-child");
    session(db, "b", "Write docs", null, "/Users/someone/site");
    await request(db, "a", "m1", 100, 10, NOW - 1000, 0.01);
    await request(db, "a-child", "m1", 300, 30, NOW - 900);
    await request(db, "a-grandchild", "m2", 50, 5, NOW - 800);
    await request(db, "b", "m2", 1000, 100, NOW - 700, 0.02);
    // Outside the range: not counted.
    await request(db, "a", "m1", 99_999, 1, NOW - 40 * DAY);

    const result = await queryAppUsage(db, { since: NOW - 7 * DAY, until: NOW, tzOffsetMs: 0 });
    assert.deepEqual(
      result.topTasks.map((task) => [task.sessionId, task.title, task.totalTokens, task.requestCount]),
      [
        ["b", "Write docs", 1100, 1],
        ["a", "Refactor parser", 495, 3],
      ],
    );
    const a = result.topTasks.find((task) => task.sessionId === "a")!;
    // One priced request of three: the known cost is a lower bound and the rest is unpriced.
    assert.equal(a.costUsd, 0.01);
    assert.equal(a.unpricedTokens, 385);
    assert.equal(a.directory, "/Users/someone/app");
    assert.equal(a.lastActiveAt, NOW - 800);
    // Child sessions never appear as their own rows.
    assert.ok(!result.topTasks.some((task) => task.sessionId.includes("child")));
  } finally {
    db.close();
  }
});

test("top tasks are limited and tool activity counts calls, errors and durations", async () => {
  const db = database();
  try {
    for (let index = 0; index < APP_USAGE_TOP_TASK_LIMIT + 3; index += 1) {
      session(db, `s${index}`, `Task ${index}`);
      await request(db, `s${index}`, "m", index + 1, 0, NOW - 1000 + index);
    }
    await tool(db, "s0", "Read", "completed", 10, NOW - 500);
    await tool(db, "s0", "Read", "completed", 30, NOW - 400);
    await tool(db, "s1", "Bash", "error", 100, NOW - 300);
    await tool(db, "s1", "Read", "error", 20, NOW - 200);

    const result = await queryAppUsage(db, { since: NOW - DAY, until: NOW, tzOffsetMs: 0 });
    assert.equal(result.topTasks.length, APP_USAGE_TOP_TASK_LIMIT);
    assert.equal(result.topTasks[0]?.sessionId, `s${APP_USAGE_TOP_TASK_LIMIT + 2}`);
    assert.deepEqual(
      result.tools.map((row) => [row.toolName, row.callCount, row.errorCount, row.avgDurationMs]),
      [
        ["Read", 3, 1, 20],
        ["Bash", 1, 1, 100],
      ],
    );
    assert.equal(result.toolTotals.toolCallCount, 4);
    assert.equal(result.toolTotals.toolErrorCount, 2);
  } finally {
    db.close();
  }
});

test("the snapshot carries top tasks, tool error rates and one daily per-model entry per day", async () => {
  const db = database();
  try {
    session(db, "s", "Daily work");
    await request(db, "s", "alpha", 100, 0, NOW - 2 * DAY);
    await request(db, "s", "beta", 40, 0, NOW - 2 * DAY + 60_000);
    await request(db, "s", "alpha", 10, 0, NOW);
    await tool(db, "s", "Edit", "error", 5, NOW - 100);
    await tool(db, "s", "Edit", "completed", 15, NOW - 50);

    const since = NOW - 7 * DAY;
    const result = await queryAppUsage(db, { since, until: NOW, tzOffsetMs: 0 });
    const snapshot = buildAppUsageSnapshot(result, {
      range: "7d",
      timeZone: "UTC",
      tzOffsetMs: 0,
      generatedAt: NOW,
      since,
      until: NOW,
    });
    appUsageSnapshotSchema.parse(snapshot);
    assert.deepEqual(snapshot.topTasks?.map((task) => [task.title, task.totalTokens]), [["Daily work", 150]]);
    assert.equal(snapshot.tools[0]?.errorRate, 0.5);
    // The cross-session history: 8 calendar days (the range and today), tokens per model per day.
    assert.equal(snapshot.dailyModelUsage.length, 8);
    const twoDaysAgo = snapshot.dailyModelUsage.find((day) => day.date === isoDay(NOW - 2 * DAY));
    assert.deepEqual(
      twoDaysAgo?.models.sort((left, right) => String(left.modelId).localeCompare(String(right.modelId))),
      [
        { modelId: "alpha", providerId: "local", totalTokens: 100 },
        { modelId: "beta", providerId: "local", totalTokens: 40 },
      ],
    );
    assert.deepEqual(snapshot.dailyModelUsage.at(-1), {
      date: isoDay(NOW),
      models: [{ modelId: "alpha", providerId: "local", totalTokens: 10 }],
    });
    assert.deepEqual(snapshot.dailyModelUsage.find((day) => day.date === isoDay(NOW - DAY))?.models, []);
    assert.equal(snapshot.summary.totalSessions, 0, "no turn records were written");
  } finally {
    db.close();
  }
});
