import assert from "node:assert/strict";
import test from "node:test";
import {
  autoSettleCandidateForTask,
  DEFAULT_TASK_REST_SETTINGS,
  selectAutoSettleKeys,
} from "../src/sidebar-tasks/taskRest.ts";

const now = 10 * 86_400_000;
const data = {
  entries: {},
  settings: { ...DEFAULT_TASK_REST_SETTINGS, autoSettleEnabled: true, autoSettleIdleDays: 3 },
};
const base = {
  key: "w::a",
  updatedAt: now - 5 * 86_400_000,
  active: false,
  needsAttention: false,
  pinned: false,
};

test("row 3180: a merged or closed watched pull request settles at once, an open one holds it", () => {
  const merged = autoSettleCandidateForTask({ ...base, updatedAt: now, watch: { status: "merged" } });
  assert.equal(merged.pullRequest, "ended");
  assert.equal(merged.watchPending, false);
  assert.deepEqual(selectAutoSettleKeys([merged], data, now), ["w::a"]);

  const closed = autoSettleCandidateForTask({ ...base, updatedAt: now, watch: { status: "closed" } });
  assert.deepEqual(selectAutoSettleKeys([closed], data, now), ["w::a"]);

  const open = autoSettleCandidateForTask({ ...base, watch: { status: "open" } });
  assert.equal(open.pullRequest, "open");
  assert.equal(open.watchPending, true);
  assert.deepEqual(selectAutoSettleKeys([open], data, now), []);

  // A kept-open PR is still never settled while it is watched, but the keep-open option also holds a
  // linked open PR that has no watch.
  const keepOpen = { ...data, settings: { ...data.settings, autoSettleKeepOpenPr: true } };
  const linked = autoSettleCandidateForTask({ ...base, linkedPullRequestCount: 1 });
  assert.equal(linked.pullRequest, "open");
  assert.equal(linked.watchPending, false);
  assert.deepEqual(selectAutoSettleKeys([linked], keepOpen, now), []);
  assert.deepEqual(selectAutoSettleKeys([linked], data, now), ["w::a"]);
});

test("row 3180: a running or waiting task, a pinned one and the user's own clock win", () => {
  const running = autoSettleCandidateForTask({ ...base, active: true, watch: { status: "merged" } });
  assert.equal(running.busy, true);
  assert.deepEqual(selectAutoSettleKeys([running], data, now), []);

  const waiting = autoSettleCandidateForTask({ ...base, needsAttention: true, watch: { status: "merged" } });
  assert.deepEqual(selectAutoSettleKeys([waiting], data, now), []);

  const pinned = autoSettleCandidateForTask({ ...base, pinned: true, watch: { status: "merged" } });
  assert.deepEqual(selectAutoSettleKeys([pinned], data, now), []);

  // The agent updated the task an hour ago, but the user last wrote five days ago: it settles.
  const oldUserMessage = autoSettleCandidateForTask({ ...base, updatedAt: now - 3_600_000, lastUserMessageAt: now - 5 * 86_400_000 });
  assert.deepEqual(selectAutoSettleKeys([oldUserMessage], data, now), ["w::a"]);
  // The user wrote an hour ago even though the task's own update is old: it stays.
  const freshUserMessage = autoSettleCandidateForTask({ ...base, updatedAt: now - 5 * 86_400_000, lastUserMessageAt: now - 3_600_000 });
  assert.deepEqual(selectAutoSettleKeys([freshUserMessage], data, now), []);
});
