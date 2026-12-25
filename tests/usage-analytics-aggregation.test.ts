// Run with: pnpm exec tsx --test tests/usage-analytics-aggregation.test.ts
// Local usage analytics (specs/settings-structure.md, "Usage stats"): model requests, turns and tool
// calls recorded in a real agent database (all migrations) over six days, two sessions, two models
// and two tools are aggregated by the store query and the snapshot builder that `v4/usage/stats`
// returns to Settings → Usage: tokens and share by model, tool activity with error rates, sessions,
// turn durations, projects, active days, streaks, the heatmap levels and the local-day boundary of
// the requested time zone. Nothing is mocked; the numbers are the sums of the recorded rows.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runSqliteSessionMigrations } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/migration-runner.ts";
import {
  queryAppUsage,
  recordModelUsage,
  upsertToolUsage,
  upsertTurnUsage,
} from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/repositories/usage.ts";
import { buildAppUsageSnapshot } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/usage-stats-builder.ts";
import { appUsageSnapshotSchema } from "../packages/shared/src/usage-stats.ts";
import { applyUsageModelView, usageModelViewSchema } from "../packages/shared/src/usage-model-view.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
// Midnight UTC today; day k is k days ago. Rows start at 06:00 unless stated.
const today = Math.floor(Date.now() / DAY) * DAY;
const at = (daysAgo: number, hours = 6) => today - daysAgo * DAY + hours * HOUR;
const dayOf = (daysAgo: number) => new Date(today - daysAgo * DAY).toISOString().slice(0, 10);

async function recordedDatabase(): Promise<DatabaseSync> {
  const db = new DatabaseSync(":memory:");
  runSqliteSessionMigrations(db, ":memory:");
  for (const [id, directory] of [
    ["s1", "/work/app"],
    ["s2", "/work/site"],
  ]) {
    db.prepare(
      `insert into session (id, project_id, slug, directory, title, version, time_created, time_updated)
       values (?, ?, ?, ?, 't', '1', 1, 1)`,
    ).run(id, `project-${id}`, id, directory);
  }
  const model = (id: string, sessionID: string, modelId: string, startedAt: number, input: number, output: number, status: "completed" | "error" = "completed") =>
    recordModelUsage(db, {
      id,
      logicalRequestId: id,
      sessionID: sessionID as never,
      querySource: "main_turn",
      providerId: "local",
      modelId,
      status,
      startedAt,
      inputTokens: input,
      outputTokens: output,
    });
  await model("r1", "s1", "big-model", at(0), 1_000, 200);
  await model("r6", "s1", "big-model", at(0, 7), 0, 0, "error");
  await model("r2", "s1", "small-model", at(1, 23.5), 500, 100); // 23:30 UTC yesterday
  await model("r3", "s2", "big-model", at(3), 800, 100);
  await model("r4", "s2", "small-model", at(4), 80, 20);
  await model("r5", "s2", "big-model", at(5), 250, 50);

  const tool = (id: string, toolName: string, startedAt: number, durationMs: number, status: "completed" | "error" = "completed") =>
    upsertToolUsage(db, { id, sessionID: "s1" as never, toolCallID: id, toolName, status, startedAt, durationMs });
  await tool("t1", "Read", at(0), 100);
  await tool("t2", "Read", at(1), 300);
  await tool("t3", "Read", at(3), 200);
  await tool("t4", "Bash", at(0), 1_000);
  await tool("t5", "Bash", at(1), 3_000, "error");

  const turn = (sessionID: string, turnID: string, startedAt: number, durationMs: number, status: "completed" | "error" = "completed") =>
    upsertTurnUsage(db, { sessionID: sessionID as never, turnID: turnID as never, status, startedAt, durationMs });
  await turn("s1", "u1", at(0), 1_000);
  await turn("s1", "u2", at(1), 3_000);
  await turn("s2", "u3", at(3), 2_000);
  await turn("s2", "u4", at(4), 9_999, "error");
  return db;
}

test("usage is aggregated by model, tool, session, project and local day", async () => {
  const db = await recordedDatabase();
  try {
    const until = today + DAY - 1;
    const since = until - 7 * DAY;
    const result = await queryAppUsage(db, { since, until, tzOffsetMs: 0 });
    const snapshot = buildAppUsageSnapshot(result, { range: "7d", timeZone: "UTC", tzOffsetMs: 0, generatedAt: until, since, until });

    // Totals are the sums of the six requests; the failed request counts as a request and an error.
    assert.equal(snapshot.summary.totalTokens, 3_100);
    assert.equal(snapshot.summary.inputTokens, 2_630);
    assert.equal(snapshot.summary.outputTokens, 470);
    assert.equal(snapshot.summary.modelErrorRate, 1 / 6);

    // Tokens by model, largest first, with shares of all model tokens.
    assert.deepEqual(
      snapshot.models.map((row) => [row.modelId, row.totalTokens, row.requestCount]),
      [
        ["big-model", 2_400, 4],
        ["small-model", 700, 2],
      ],
    );
    assert.equal(snapshot.models[0]!.share, 2_400 / 3_100);
    assert.equal(snapshot.models[1]!.share, 700 / 3_100);
    assert.deepEqual(snapshot.summary.favoriteModel, { modelId: "big-model", totalTokens: 2_400, share: 2_400 / 3_100 });

    // Tool activity: calls, errors, error rate and average duration per tool.
    assert.deepEqual(
      snapshot.tools.map((row) => [row.toolName, row.callCount, row.errorCount, row.errorRate, row.avgDurationMs]),
      [
        ["Read", 3, 0, 0, 200],
        ["Bash", 2, 1, 0.5, 2_000],
      ],
    );
    assert.equal(snapshot.summary.toolCallCount, 5);
    assert.equal(snapshot.summary.toolErrorRate, 1 / 5);

    // Sessions and turns: the failed turn counts but has no duration in the average.
    assert.equal(snapshot.summary.totalSessions, 2);
    assert.equal(snapshot.summary.totalTurns, 4);
    assert.equal(snapshot.summary.avgTurnDurationMs, 2_000);
    assert.equal(snapshot.summary.longestSessionMs, 4_000);

    // Projects are the sessions' folders.
    assert.deepEqual(
      snapshot.projects.map((row) => [row.directory, row.sessionCount, row.totalTokens]),
      [
        ["/work/app", 1, 1_800],
        ["/work/site", 1, 1_300],
      ],
    );

    // Days: active today, yesterday, and 3–5 days ago; two days ago is empty.
    assert.equal(snapshot.summary.activeDays, 5);
    assert.equal(snapshot.summary.currentStreakDays, 2);
    assert.equal(snapshot.summary.longestStreakDays, 3);
    assert.equal(snapshot.summary.peakDayTokens, 1_200);

    // Heatmap: eight days (range start through today) in weeks of seven, levels by quarter of the peak.
    assert.equal(snapshot.heatmap.startDate, dayOf(7));
    assert.equal(snapshot.heatmap.endDate, dayOf(0));
    assert.equal(snapshot.heatmap.weeks.length, 2);
    const cells = new Map(
      snapshot.heatmap.weeks.flatMap((week) => week.days).filter((cell) => cell !== null).map((cell) => [cell!.date, cell!]),
    );
    assert.equal(cells.size, 8);
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5].map((daysAgo) => [cells.get(dayOf(daysAgo))!.totalTokens, cells.get(dayOf(daysAgo))!.level]),
      [
        [1_200, 4],
        [600, 2],
        [0, 0],
        [900, 3],
        [100, 1],
        [300, 1],
      ],
    );
    assert.equal(cells.get(dayOf(1))!.toolCallCount, 2);
    assert.equal(cells.get(dayOf(1))!.turnCount, 1);

    // The daily trend lists each model's tokens per day, with the provider of the same pair.
    const trend = new Map(snapshot.dailyModelUsage.map((day) => [day.date, day.models]));
    assert.deepEqual(trend.get(dayOf(0)), [{ modelId: "big-model", providerId: "local", totalTokens: 1_200 }]);
    assert.deepEqual(trend.get(dayOf(1)), [{ modelId: "small-model", providerId: "local", totalTokens: 600 }]);
    assert.deepEqual(trend.get(dayOf(2)), []);

    // One hour east of UTC, yesterday's 23:30 request belongs to today.
    const east = await queryAppUsage(db, { since, until, tzOffsetMs: HOUR });
    const eastDays = new Map(east.days.map((day) => [day.dayIndex, day.totalTokens]));
    assert.equal(eastDays.get(today / DAY), 1_800);
    assert.equal(eastDays.get(today / DAY - 1) ?? 0, 0);

    // "All time" starts at the first recorded day.
    const all = buildAppUsageSnapshot(await queryAppUsage(db, { since: 0, until, tzOffsetMs: 0 }), {
      range: "all",
      timeZone: "UTC",
      tzOffsetMs: 0,
      generatedAt: until,
      since: 0,
      until,
    });
    assert.equal(all.heatmap.startDate, dayOf(5));
    assert.equal(all.summary.totalTokens, 3_100);

    // A window that holds only today leaves the older rows out.
    const todayOnly = await queryAppUsage(db, { since: today, until, tzOffsetMs: 0 });
    assert.equal(todayOnly.totals.totalTokens, 1_200);
    assert.equal(todayOnly.toolTotals.toolCallCount, 2);
  } finally {
    db.close();
  }
});

// Rows 3118 and 3119: two providers serve one model name. The store query and the snapshot builder
// must keep the pairs apart in the totals and the daily trend, and a provider-scoped filter must
// then keep the right one. `p1/same-model` 100 + `p2/same-model` 900 must never become 1000 under p1.
test("the same model id under two providers stays separate through the migrated query and snapshot", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    runSqliteSessionMigrations(db, ":memory:");
    db.prepare(
      `insert into session (id, project_id, slug, directory, title, version, time_created, time_updated)
       values ('s1', 'project-s1', 's1', '/work/app', 't', '1', 1, 1)`,
    ).run();
    const request = (id: string, providerId: string, input: number, startedAt: number) =>
      recordModelUsage(db, {
        id, logicalRequestId: id, sessionID: "s1" as never, querySource: "main_turn",
        providerId, modelId: "same-model", status: "completed", startedAt, inputTokens: input, outputTokens: 0,
      });
    await request("r-p1", "p1", 100, at(0, 1));
    await request("r-p2", "p2", 900, at(0, 2));

    const until = today + DAY - 1;
    const since = until - 7 * DAY;
    const result = await queryAppUsage(db, { since, until, tzOffsetMs: 0 });
    const resultTotals = result.models.map((row) => [`${row.providerId}/same-model`, row.totalTokens]).sort();
    assert.deepEqual(resultTotals, [["p1/same-model", 100], ["p2/same-model", 900]]);
    const resultDaily = result.dayModels.map((row) => [`${row.providerId}/same-model`, row.totalTokens]).sort();
    assert.deepEqual(resultDaily, [["p1/same-model", 100], ["p2/same-model", 900]]);

    const snapshot = appUsageSnapshotSchema.parse(
      buildAppUsageSnapshot(result, { range: "7d", timeZone: "UTC", tzOffsetMs: 0, generatedAt: until, since, until }),
    );
    const snapshotTotals = snapshot.models.map((row) => [`${row.providerId}/same-model`, row.totalTokens]).sort();
    assert.deepEqual(snapshotTotals, [["p1/same-model", 100], ["p2/same-model", 900]]);
    const snapshotDaily = snapshot.dailyModelUsage.at(-1)!.models.map((row) => [`${row.providerId}/same-model`, row.totalTokens]).sort();
    assert.deepEqual(snapshotDaily, [["p1/same-model", 100], ["p2/same-model", 900]]);

    // Hiding p2 keeps p1's 100 in both the totals and the daily trend.
    const hideP2 = applyUsageModelView(
      snapshot,
      usageModelViewSchema.parse({ filter: { mode: "hide", entries: ["p2/same-model"] } }),
    );
    assert.deepEqual(hideP2.snapshot.models.map((row) => [row.providerId, row.totalTokens]), [["p1", 100]]);
    assert.equal(hideP2.snapshot.summary.totalTokens, 100);
    assert.deepEqual(
      hideP2.snapshot.dailyModelUsage.at(-1)!.models.map((row) => [row.providerId, row.totalTokens]),
      [["p1", 100]],
    );

    // A mapped model keeps its filter: hiding the source stays hidden; hiding the target moves p2 under p1.
    const hiddenSource = applyUsageModelView(
      snapshot,
      usageModelViewSchema.parse({ filter: { mode: "hide", entries: ["p2/same-model"] }, map: { "p2/same-model": "p1/same-model" } }),
    );
    assert.deepEqual(hiddenSource.snapshot.models.map((row) => [row.providerId, row.totalTokens]), [["p1", 100]]);
    const hiddenTarget = applyUsageModelView(
      snapshot,
      usageModelViewSchema.parse({ filter: { mode: "hide", entries: ["p1/same-model"] }, map: { "p2/same-model": "p1/same-model" } }),
    );
    assert.deepEqual(hiddenTarget.snapshot.models.map((row) => [row.providerId, row.totalTokens]), [["p1", 900]]);
    assert.deepEqual(
      hiddenTarget.snapshot.dailyModelUsage.at(-1)!.models.map((row) => [row.providerId, row.totalTokens]),
      [["p1", 900]],
    );
  } finally {
    db.close();
  }
});
