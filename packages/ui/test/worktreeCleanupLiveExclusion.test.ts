// specs/worktrees.md, "Cleaning up old worktrees": the cleanup exclusion covers every live task
// known to this window's sessions indexes — running, warming up, waiting for the user, or holding
// a submitted first input — not only tasks this window's own runtime state calls running.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/worktreeCleanupLiveExclusion.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import {
  collectLiveWorktreePaths,
  isLiveSessionSummary,
} from "../src/lib/workspaceRemovalSafety.js";

function summary(partial: Partial<SessionSummary>): SessionSummary {
  return {
    sessionId: "s",
    workspaceId: "w",
    title: "t",
    phase: "completedSuccess",
    sessionEnded: true,
    hasBackgroundWork: false,
    lastActivityAt: 1,
    createdAt: 1,
    ...partial,
  } as SessionSummary;
}

function index(workspacePath: string, sessions: SessionSummary[]) {
  return { workspacePath, sessions };
}

test("live means running, warming up, waiting for the user, or holding submitted input", () => {
  assert.equal(isLiveSessionSummary(summary({ phase: "running" })), true);
  assert.equal(isLiveSessionSummary(summary({ phase: "prewarming" })), true);
  assert.equal(
    isLiveSessionSummary(
      summary({ phase: "running", pendingInteraction: { interactionId: "i", kind: "permission" } }),
    ),
    true,
  );
  // A pending interaction is live even if a future phase split stops calling it running.
  assert.equal(
    isLiveSessionSummary(
      summary({ phase: "completedSuccess", pendingInteraction: { interactionId: "i", kind: "userInput" } }),
    ),
    true,
  );
  assert.equal(isLiveSessionSummary(summary({ phase: "draft", hasQueuedInput: true })), true);
  assert.equal(isLiveSessionSummary(summary({ phase: "draft" })), false);
  assert.equal(isLiveSessionSummary(summary({ phase: "completedSuccess" })), false);
  assert.equal(isLiveSessionSummary(summary({ phase: "completedInterrupted" })), false);
  assert.equal(isLiveSessionSummary(summary({ phase: "error" })), false);
});

test("only workspaces with a live session are collected, once each", () => {
  const paths = collectLiveWorktreePaths([
    index("/wt/running", [summary({ phase: "running" })]),
    index("/wt/waiting", [
      summary({ phase: "completedSuccess" }),
      summary({ pendingInteraction: { interactionId: "i", kind: "permission" } }),
    ]),
    index("/wt/done", [summary({ phase: "completedSuccess" }), summary({ phase: "error" })]),
    index("/wt/empty", []),
    index("/wt/running", [summary({ phase: "prewarming" })]),
  ]);
  assert.deepEqual([...paths].sort(), ["/wt/running", "/wt/waiting"]);
});
