import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletTaskMeta } from "@orvlet/shared";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import { buildTaskEntityKey } from "../src/lib/taskQueryCache.js";
import { taskNeedsAttention } from "../src/sidebar-tasks/taskAttention.js";
import {
  autoSettleCandidateForTask,
  DEFAULT_TASK_REST_SETTINGS,
  selectAutoSettleKeys,
} from "../src/sidebar-tasks/taskRest.js";
import { buildTaskListResult } from "../src/v4/buildTaskListResultFromSessions.js";
import { mapSessionSummaryToTaskMeta } from "../src/v4/mapSessionSummaryToTaskMeta.js";
import { isTaskListRowActive } from "../src/v4/taskListRowActivity.js";

// Row 3180: the sidebar clock sees tasks-index rows (which own lastUserMessageAt) merged with
// sessions-index summaries (which do not carry it). The merged row the clock reads must keep the
// user's own message time, so a task the agent touched a minute ago still settles when the user
// last wrote five days ago.
test("row 3180: the merged sidebar row keeps lastUserMessageAt and auto-settles", () => {
  const now = 1_800_000_000_000;
  const day = 86_400_000;
  const indexTask: OrvletTaskMeta = {
    taskId: "alpha",
    traceId: "fixture",
    title: "alpha task",
    workspacePath: "/p",
    createdAt: now - 6 * day,
    updatedAt: now - 60_000,
    lastUserMessageAt: now - 5 * day,
    mode: "edit",
    status: "completed",
    completedAt: 0,
  };
  const summary = {
    sessionId: "alpha",
    title: "alpha task",
    titleSource: "custom",
    createdAt: now - 6 * day,
    lastActivityAt: now - 60_000,
    phase: "completedSuccess",
    hasBackgroundWork: false,
    sessionEnded: true,
  } as unknown as SessionSummary;
  const sessionTask = mapSessionSummaryToTaskMeta(summary, { workspacePath: "/p" });

  const result = buildTaskListResult({
    taskIndexItems: [indexTask],
    sessions: [sessionTask],
    kind: "timeline",
    pinnedIds: new Set<string>(),
    archivedIds: new Set<string>(),
    sortBy: "updated",
  });
  assert.equal(result.items.length, 1);
  const row = result.items[0]!;
  assert.equal(row.lastUserMessageAt, now - 5 * day, "the merged row keeps the user's message time");

  const candidate = autoSettleCandidateForTask({
    key: buildTaskEntityKey(row),
    updatedAt: row.updatedAt,
    active: isTaskListRowActive(row),
    needsAttention: taskNeedsAttention(row),
    pinned: false,
    ...(row.lastUserMessageAt ? { lastUserMessageAt: row.lastUserMessageAt } : {}),
    watch: null,
    linkedPullRequestCount: row.pullRequests?.length ?? 0,
  });
  assert.equal(candidate.busy, false);
  const data = {
    entries: {},
    settings: { ...DEFAULT_TASK_REST_SETTINGS, autoSettleEnabled: true, autoSettleIdleDays: 3 },
  };
  assert.deepEqual(selectAutoSettleKeys([candidate], data, now), [candidate.key]);
});
