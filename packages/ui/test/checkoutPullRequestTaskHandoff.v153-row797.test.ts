import assert from "node:assert/strict";
import test from "node:test";
import {
  addOpenWorktreeTaskListener,
  requestOpenWorktreeTask,
} from "../src/git-action-menu/worktreeTaskEvents.js";

test("pull request checkout handoff keeps its worktree path and draft text together", () => {
  const globals = globalThis as { window?: EventTarget };
  const hadWindow = "window" in globals;
  const previousWindow = globals.window;
  globals.window = new EventTarget();

  const seen: Array<{ worktreePath: string; draftText?: string }> = [];
  const dispose = addOpenWorktreeTaskListener((request) => seen.push(request));
  try {
    requestOpenWorktreeTask({
      worktreePath: "/tmp/orvlet-worktrees/pr-12",
      draftText: "Pull request #12: Keep this in the new task draft.\n",
    });

    assert.deepEqual(seen, [
      {
        worktreePath: "/tmp/orvlet-worktrees/pr-12",
        draftText: "Pull request #12: Keep this in the new task draft.\n",
      },
    ]);

    dispose();
    requestOpenWorktreeTask({
      worktreePath: "/tmp/orvlet-worktrees/pr-13",
      draftText: "Another draft",
    });
    assert.equal(seen.length, 1, "the Root listener no longer handles events after it is removed");
  } finally {
    dispose();
    if (hadWindow) globals.window = previousWindow;
    else delete globals.window;
  }
});
