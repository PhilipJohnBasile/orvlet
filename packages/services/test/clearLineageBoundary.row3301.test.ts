// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/clearLineageBoundary.row3301.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  clearBoundaryOrdinalFromRuns,
  evaluateClearTransferGuard,
  findLatestClearBoundary,
  prepareForkContextAfterClear,
  prepareMergeBackSummaryAfterClear,
  prepareScheduledFreshTurnContext,
  sliceContextAfterClearBoundary,
  type ClearBoundaryMessageEntry,
  type ClearBoundaryRunRecord,
  type PendingContextTransfer,
} from "../src/context-transfer/clearLineageBoundary.js";
import { createStateFileHandoffService } from "../src/session/stateFileHandoffService.js";

const LOCAL_WS = { workspacePath: "/work/app" };
const REMOTE_SAME_PATH_WS = { workspacePath: "/work/app", workspaceIdentity: "remote:ssh:box:22:dev:/work/app" };

test("clearBoundaryOrdinalFromRuns ignores queued, cancelled-before-start, and scheduled fresh runs", () => {
  const runs: ClearBoundaryRunRecord[] = [
    { ordinal: 1, status: "completed" },
    { ordinal: 2, status: "completed", freshContext: true, boundaryId: "clr-1" },
    { ordinal: 3, status: "completed", freshContext: true, scheduledTaskId: "sched-nightly" },
    { ordinal: 4, status: "queued", freshContext: true },
    { ordinal: 5, status: "cancelled_before_start", freshContext: true },
    { ordinal: 6, status: "completed", freshContext: true, cancelledBeforeStart: true },
  ];
  assert.equal(clearBoundaryOrdinalFromRuns(runs), 2);
});

test("sliceContextAfterClearBoundary strictly drops pre-clear secrets and scheduled fresh side turns", () => {
  const entries: ClearBoundaryMessageEntry[] = [
    { id: "m1", ordinal: 1, role: "user", text: "Here is SECRET_TOKEN_BEFORE_CLEAR_1" },
    { id: "m2", ordinal: 2, role: "assistant", text: "Acknowledged SECRET_TOKEN_BEFORE_CLEAR_1" },
    { id: "c1", ordinal: 3, marker: { type: "compact", strategy: "clear", status: "success", boundaryId: "b-1" } },
    { id: "m3", ordinal: 4, role: "user", text: "First clear era secret SECRET_TOKEN_BEFORE_CLEAR_2" },
    { id: "c2", ordinal: 5, marker: { type: "compact", strategy: "clear", status: "failed" } },
    { id: "c3", ordinal: 6, clearMarker: true, boundaryId: "b-2" },
    { id: "sched1", ordinal: 7, role: "user", text: "Scheduled side check", freshContext: true, scheduledTaskId: "sched-1" },
    { id: "m4", ordinal: 8, role: "user", text: "Post-clear work item" },
    { id: "m5", ordinal: 9, role: "assistant", text: "Post-clear answer" },
  ];

  const boundary = findLatestClearBoundary(entries);
  assert.equal(boundary?.boundaryId, "b-2");
  assert.equal(boundary?.index, 5);

  const sliced = sliceContextAfterClearBoundary(entries);
  assert.equal(sliced.reason, "sliced-after-clear");
  assert.equal(sliced.omittedBeforeBoundaryCount, 6);
  assert.equal(sliced.omittedScheduledFreshCount, 1);
  assert.deepEqual(
    sliced.items.map((item) => item.id),
    ["m4", "m5"],
  );
  const joined = sliced.items.map((item) => item.text ?? "").join("\n");
  assert.doesNotMatch(joined, /SECRET_TOKEN_BEFORE_CLEAR/u);
  assert.doesNotMatch(joined, /Scheduled side check/u);
});

test("prepareForkContextAfterClear and prepareMergeBackSummaryAfterClear never leak pre-clear history or cross workspace identities", () => {
  const preAndPostEntries: ClearBoundaryMessageEntry[] = [
    { id: "old-1", turnIndex: 1, role: "user", text: "PRE_CLEAR_API_KEY=sk-live-999" },
    { id: "old-2", turnIndex: 1, role: "assistant", text: "Using sk-live-999" },
    { id: "clear-1", marker: { type: "compact", strategy: "clear", status: "success", boundaryId: "b-fork" } },
    { id: "new-1", turnIndex: 2, role: "assistant", text: "Implemented clean cache fix", fileCount: 2 },
  ];

  const forkCtx = prepareForkContextAfterClear({
    sourceThreadId: "thread-parent",
    sourceWorkspace: LOCAL_WS,
    targetWorkspace: LOCAL_WS,
    entries: preAndPostEntries,
  });
  assert.equal(forkCtx.omittedBeforeBoundaryCount, 3);
  assert.deepEqual(forkCtx.items.map((entry) => entry.id), ["new-1"]);

  const mergeBack = prepareMergeBackSummaryAfterClear({
    forkThreadId: "thread-fork",
    forkTitle: "Cache fix branch",
    targetThreadId: "thread-parent",
    forkWorkspace: LOCAL_WS,
    targetWorkspace: LOCAL_WS,
    entries: preAndPostEntries,
  });
  assert.equal(mergeBack.hasContent, true);
  assert.ok(mergeBack.summaryMarkdown);
  assert.match(mergeBack.summaryMarkdown, /Implemented clean cache fix/u);
  assert.doesNotMatch(mergeBack.summaryMarkdown, /sk-live-999/u);

  // A fork cleared with no subsequent turns produces null merge-back summary (never falls back to pre-clear turns).
  const clearedEmptyMerge = prepareMergeBackSummaryAfterClear({
    forkThreadId: "thread-fork-empty",
    forkTitle: "Cleared fork",
    targetThreadId: "thread-parent",
    forkWorkspace: LOCAL_WS,
    targetWorkspace: LOCAL_WS,
    entries: preAndPostEntries.slice(0, 3),
  });
  assert.equal(clearedEmptyMerge.hasContent, false);
  assert.equal(clearedEmptyMerge.summaryMarkdown, null);
  assert.equal(clearedEmptyMerge.items.length, 0);

  // Remote workspace with same path cannot fork or merge back into local workspace.
  assert.throws(
    () =>
      prepareForkContextAfterClear({
        sourceThreadId: "thread-parent",
        sourceWorkspace: LOCAL_WS,
        targetWorkspace: REMOTE_SAME_PATH_WS,
        entries: preAndPostEntries,
      }),
    /workspace identities/u,
  );
  assert.throws(
    () =>
      prepareMergeBackSummaryAfterClear({
        forkThreadId: "thread-fork",
        forkTitle: "Cross-host",
        targetThreadId: "thread-parent",
        forkWorkspace: REMOTE_SAME_PATH_WS,
        targetWorkspace: LOCAL_WS,
        entries: preAndPostEntries,
      }),
    /workspace identities/u,
  );
});

test("evaluateClearTransferGuard enforces pending fork, pending merge-back, multi-fork, and scheduled fresh rules", () => {
  const pendingFork: PendingContextTransfer = {
    id: "xfer-fork-1",
    kind: "fork",
    sourceThreadId: "thread-parent",
    targetThreadId: "thread-child",
    workspacePath: "/work/app",
    createdAt: 100,
    state: "pending",
  };
  const pendingMergeA: PendingContextTransfer = {
    id: "xfer-merge-a",
    kind: "merge_back",
    sourceThreadId: "thread-fork-a",
    targetThreadId: "thread-parent",
    workspacePath: "/work/app",
    createdAt: 200,
    state: "pending",
  };
  const pendingMergeB: PendingContextTransfer = {
    id: "xfer-merge-b",
    kind: "merge_back",
    sourceThreadId: "thread-fork-b",
    targetThreadId: "thread-parent",
    workspacePath: "/work/app",
    createdAt: 201,
    state: "pending",
  };

  // Explicit user /clear supersedes pending fork transfer so pre-clear fork context cannot inject.
  const userClearFork = evaluateClearTransferGuard({
    threadId: "thread-child",
    workspace: LOCAL_WS,
    freshContext: true,
    pendingTransfers: [pendingFork],
  });
  assert.equal(userClearFork.allowed, true);
  if (userClearFork.allowed) {
    assert.deepEqual(userClearFork.supersedesForkTransferIds, ["xfer-fork-1"]);
    assert.equal(userClearFork.activeForkTransfer, undefined);
  }

  // Scheduled fresh run must NOT drop a pending fork transfer — it is refused while fork is pending.
  const schedBlockedByFork = evaluateClearTransferGuard({
    threadId: "thread-child",
    workspace: LOCAL_WS,
    freshContext: true,
    scheduledTaskId: "sched-hourly",
    pendingTransfers: [pendingFork],
  });
  assert.equal(schedBlockedByFork.allowed, false);
  if (!schedBlockedByFork.allowed) assert.equal(schedBlockedByFork.code, "fresh_blocked_by_pending_transfer");

  // /clear while a merge-back is pending is refused with guidance to apply merged context first.
  const clearBlockedByMerge = evaluateClearTransferGuard({
    threadId: "thread-parent",
    workspace: LOCAL_WS,
    freshContext: true,
    pendingTransfers: [pendingMergeA],
  });
  assert.equal(clearBlockedByMerge.allowed, false);
  if (!clearBlockedByMerge.allowed) {
    assert.equal(clearBlockedByMerge.code, "pending_merge_back_requires_message");
    assert.match(clearBlockedByMerge.message, /without \/clear/u);
  }

  // Multiple pending merge-backs from distinct forks are refused.
  const multiMerge = evaluateClearTransferGuard({
    threadId: "thread-parent",
    workspace: LOCAL_WS,
    freshContext: false,
    pendingTransfers: [pendingMergeA, pendingMergeB],
  });
  assert.equal(multiMerge.allowed, false);
  if (!multiMerge.allowed) assert.equal(multiMerge.code, "multiple_merge_back_sources");

  // Workspace identity mismatch on a pending transfer is refused.
  const wrongWorkspace = evaluateClearTransferGuard({
    threadId: "thread-child",
    workspace: REMOTE_SAME_PATH_WS,
    freshContext: false,
    pendingTransfers: [pendingFork],
  });
  assert.equal(wrongWorkspace.allowed, false);
  if (!wrongWorkspace.allowed) assert.equal(wrongWorkspace.code, "workspace_identity_mismatch");
});

test("prepareScheduledFreshTurnContext isolates fresh scheduled turns and StateFileHandoffService honors /clear slicing", () => {
  const entries: ClearBoundaryMessageEntry[] = [
    { id: "m1", ordinal: 1, role: "user", text: "TOP_SECRET_BEFORE_CLEAR" },
    { id: "c1", ordinal: 2, clearMarker: true, boundaryId: "clr-42" },
    { id: "m2", ordinal: 3, role: "user", text: "Current session message" },
  ];

  const scheduled = prepareScheduledFreshTurnContext({
    threadId: "thread-1",
    scheduledTaskId: "sched-1",
    workspace: LOCAL_WS,
    entries,
  });
  assert.equal(scheduled.allowed, true);
  if (scheduled.allowed) {
    assert.deepEqual(scheduled.items, []);
    assert.equal(scheduled.preservedThreadBoundaryOrdinal, 2);
    assert.equal(scheduled.omittedPriorCount, 3);
  }

  // StateFileHandoffService wiring slices strictly after /clear.
  const handoffService = createStateFileHandoffService();
  const sliced = handoffService.sliceTranscriptForHandoff(entries);
  assert.deepEqual(sliced.items.map((item) => item.id), ["m2"]);
  assert.equal(sliced.omittedBeforeBoundaryCount, 2);
});
