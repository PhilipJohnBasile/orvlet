// Run with: pnpm exec tsx --test tests/desktop-quit-guard.test.ts
// Quit and close guard while tasks run: the Host's task tracker reports running sessions and their
// titles, Main keeps them per Host (HostRunningTaskCounts, the object desktopHostProcess updates),
// and the decision and dialog (appQuitGuard, used by before-quit and the last-window close) name the
// running work. Cancel keeps the app/window; the action button proceeds; a setting can turn the
// running-task question off (temporary chats still ask).
import assert from "node:assert/strict";
import test from "node:test";
import { createHostWorkspaceTaskTracker } from "../packages/desktop/src/host/hostWorkspaceTaskTracker.ts";
import {
  buildAppQuitDialogOptions,
  confirmAppQuitWith,
  HostRunningTaskCounts,
  shouldConfirmAppQuit,
  type AppQuitDialogOptions,
} from "../packages/desktop/src/main/appQuitGuard.ts";
import { attachMainWindowCloseLifecycle } from "../packages/desktop/src/main/desktopWindowCloseLifecycle.ts";

test("running tasks reported by two Hosts are counted until they finish or the Host exits", () => {
  const counts = new HostRunningTaskCounts<string>();
  // Each Host reports its total after every change, like the Host's AgentRunningTaskCountChanged.
  const hostA = createHostWorkspaceTaskTracker(() => undefined);
  const hostB = createHostWorkspaceTaskTracker(() => undefined);
  const reportA = () =>
    counts.report("host-a", hostA.getTotalRunningTaskCount(), hostA.getRunningTaskTitles());
  const reportB = () =>
    counts.report("host-b", hostB.getTotalRunningTaskCount(), hostB.getRunningTaskTitles());
  const project = { workspacePath: "/work/project", title: "Fix the parser" };
  const remote = {
    workspacePath: "/work/project",
    workspaceIdentity: "ssh:build-box:/work/project",
    title: "Write the docs",
  };

  assert.equal(counts.total(), 0);
  hostA.begin("task-1", project);
  reportA();
  hostA.begin("task-2", { ...project, title: "Update tests" });
  reportA();
  assert.equal(hostA.begin("task-2", project), false, "the same task is counted once");
  hostB.begin("task-3", remote);
  reportB();
  assert.equal(counts.total(), 3);
  assert.deepEqual(counts.titles(), ["Fix the parser", "Update tests", "Write the docs"]);
  assert.equal(hostA.getRunningTaskCount(project), 2);
  assert.equal(hostB.getRunningTaskCount(remote), 1, "a remote workspace is its own key");

  hostA.finish("task-1", project);
  reportA();
  assert.equal(counts.total(), 2);
  assert.deepEqual(counts.titles(), ["Update tests", "Write the docs"]);
  counts.forget("host-b");
  assert.equal(counts.total(), 1, "an exited Host runs nothing");
  assert.deepEqual(counts.titles(), ["Update tests"]);
  hostA.finish("task-2", project);
  reportA();
  assert.equal(counts.total(), 0);
  assert.deepEqual(counts.titles(), []);
});

test("the guard asks only when a run or a temporary chat would be lost, and a setting can turn the run question off", () => {
  const idle = { runningAgentSessionCount: 0, temporaryChatCount: 0 };
  assert.equal(shouldConfirmAppQuit(idle), false);
  assert.equal(shouldConfirmAppQuit({ ...idle, runningAgentSessionCount: 2 }), true);
  // The answer no longer depends on the build environment: closing or quitting would interrupt the run.
  assert.equal(shouldConfirmAppQuit({ ...idle, runningAgentSessionCount: 2, confirmWhileRunning: true }), true);
  // Settings → General can turn the running-task question off; temporary chats still ask.
  assert.equal(shouldConfirmAppQuit({ ...idle, runningAgentSessionCount: 2, confirmWhileRunning: false }), false);
  assert.equal(
    shouldConfirmAppQuit({ ...idle, temporaryChatCount: 1, confirmWhileRunning: false }),
    true,
  );
});

test("the dialog names the running work, defaults to Cancel, and only the action proceeds", () => {
  const options = buildAppQuitDialogOptions({
    runningAgentSessionCount: 4,
    runningTaskTitles: ["Fix the parser", "Write the docs", "Update tests", "Fourth"],
    temporaryChatCount: 0,
  });
  assert.deepEqual(options.buttons, ["Quit", "Cancel"]);
  assert.equal(options.defaultId, 1);
  assert.equal(options.cancelId, 1);
  assert.equal(options.message, "Quit Orvlet?");
  assert.equal(
    options.detail,
    'Running: "Fix the parser", "Write the docs", "Update tests" and 1 more. Quitting interrupts them.',
  );
  assert.equal(
    buildAppQuitDialogOptions({
      runningAgentSessionCount: 2,
      runningTaskTitles: [],
      temporaryChatCount: 1,
    }).detail,
    "In progress: 2 agent tasks. Quitting interrupts them.\nTemporary chats: 1. They are not saved and will be discarded.",
  );

  const running = { runningAgentSessionCount: 1, runningTaskTitles: ["Fix the parser"], temporaryChatCount: 0 };
  const shown: AppQuitDialogOptions[] = [];
  assert.equal(confirmAppQuitWith(running, (dialog) => (shown.push(dialog), dialog.cancelId)), false, "Cancel keeps the app");
  assert.equal(confirmAppQuitWith(running, (dialog) => (shown.push(dialog), 0)), true, "Quit proceeds");
  assert.equal(shown.length, 2);
  assert.equal(
    confirmAppQuitWith({ ...running, runningAgentSessionCount: 0 }, () => {
      throw new Error("no dialog when nothing runs");
    }),
    true,
  );
});

test("closing the last window asks with its own words and names the work", () => {
  const close = buildAppQuitDialogOptions(
    {
      runningAgentSessionCount: 1,
      runningTaskTitles: ["Fix the parser"],
      temporaryChatCount: 2,
    },
    "close",
  );
  assert.deepEqual(close.buttons, ["Close", "Cancel"]);
  assert.equal(close.title, "Confirm Close");
  assert.equal(close.message, "Close this window?");
  assert.equal(
    close.detail,
    'Running: "Fix the parser". They keep running after the window closes.',
    "temporary chats are not lost by closing the window",
  );
  assert.equal(
    confirmAppQuitWith(
      { runningAgentSessionCount: 1, runningTaskTitles: ["Fix the parser"], temporaryChatCount: 0 },
      (dialog) => (dialog.message === "Close this window?" ? dialog.cancelId : 0),
      "close",
    ),
    false,
    "Cancel keeps the window",
  );
});

test("the close lifecycle prevents the close when the confirmation says Cancel", () => {
  const listeners = new Map<string, (event?: { preventDefault(): void }) => void>();
  let hidden = 0;
  const win = {
    isFullScreen: () => false,
    setFullScreen: () => undefined,
    hide: () => {
      hidden += 1;
    },
    on(event: string, listener: (event?: { preventDefault(): void }) => void) {
      listeners.set(event, listener);
      return undefined;
    },
  };
  attachMainWindowCloseLifecycle({
    win,
    label: "local-1",
    forceQuit: () => false,
    hasOtherVisibleMainWindow: () => false,
    confirmClose: () => false,
    onClosed: () => undefined,
    logger: { info: () => undefined },
  });
  let prevented = false;
  listeners.get("close")?.({ preventDefault: () => (prevented = true) });
  assert.equal(prevented, true, "Cancel keeps the window open");
  assert.equal(hidden, 0, "the window is not hidden after Cancel");
});

test("a real close warns only about the owner's running work", () => {
  const counts = new HostRunningTaskCounts<string>();
  counts.report("owner", 1, ["Save a draft"]);
  counts.report("other", 1, ["Private unrelated task"]);
  const { runningTaskCount, runningTaskTitles } = counts.forHost("owner");
  const state = { runningAgentSessionCount: runningTaskCount, runningTaskTitles, temporaryChatCount: 0 };
  assert.equal(confirmAppQuitWith(state, (options) => {
    assert.deepEqual(options.buttons, ["Close", "Cancel"]);
    assert.equal(options.defaultId, options.cancelId);
    assert.match(options.detail, /Save a draft.*interrupt.*other windows/u);
    assert.doesNotMatch(options.detail, /unrelated|keep running/u);
    return options.cancelId;
  }, "close-host"), false);
  counts.forget("owner");
  assert.equal(counts.forHost("owner").runningTaskCount, 0);
  assert.equal(counts.total(), 1);
});
