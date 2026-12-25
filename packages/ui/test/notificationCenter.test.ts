// Run with: pnpm exec tsx --test packages/ui/test/notificationCenter.test.ts
// The window's notification center (specs/notification-center.md): recording from each source,
// the master switch and per-event Never filters, deduplication, the cap, unread counting, mark
// read, clear, the single delivery path, the open-task request and the shortcut default.
import assert from "node:assert/strict";
import test from "node:test";
import { getDefaultShortcutBindings, isWindowShortcutCommandId, SHORTCUT_COMMANDS } from "@orvlet/shared";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "@orvlet/shared/notification-preferences";
import enUS from "../src/i18n/locales/en-US.js";
import {
  NOTIFICATION_CENTER_MAX_ENTRIES,
  countUnreadNotifications,
  formatUnreadBadge,
  shouldRecordNotification,
  useNotificationCenterStore,
} from "../src/notification-center/notificationCenterStore.js";
import { deliverTaskNotification } from "../src/notification-center/taskNotificationDelivery.js";
import {
  onOpenTaskFromNotificationRequest,
  requestOpenTaskFromNotification,
} from "../src/notification-center/notificationOpenRequest.js";
import { checkShortcutBindingConflict } from "../src/shortcuts/conflicts.js";

function reset(filters = { enabled: true, levels: { ...DEFAULT_NOTIFICATION_PREFERENCES.levels } }) {
  useNotificationCenterStore.setState({ entries: [], filters, open: false });
}

test("finished, failed, approval, question and pull request notices are recorded with their source", () => {
  reset();
  const shown: Array<{ taskId: string; playSound?: boolean; soundChoice?: string }> = [];
  const platform = {
    showTaskNotification: (payload: { taskId: string; playSound?: boolean; soundChoice?: string }) => shown.push(payload),
  };
  deliverTaskNotification(platform, { taskId: "t1", status: "completed", title: "Task finished", body: "Fix tests" });
  deliverTaskNotification(platform, { taskId: "t2", status: "failed", title: "Task failed", body: "Build", soundChoice: "classic" });
  deliverTaskNotification(platform, {
    taskId: "t3",
    status: "permission_request",
    requestId: "r1",
    title: "Approval needed: Deploy",
    body: "Run a shell command: make deploy",
    soundChoice: "none",
  });
  deliverTaskNotification(platform, { taskId: "t4", status: "elicitation_request", requestId: "q1", title: "Question", body: "Which?" });
  deliverTaskNotification(
    platform,
    { taskId: "t5", status: "failed", title: "Pull request #7 needs you", body: "Stopped" },
    { source: "pullRequestWatch" },
  );
  // Not a listed kind.
  deliverTaskNotification(platform, { taskId: "t6", status: "feedback_update", title: "x", body: "y" });
  deliverTaskNotification(platform, {
    taskId: "t7",
    status: "completed",
    title: "Custom sound",
    body: "Finished",
    soundChoice: "file:12345678-1234-1234-1234-1234567890ab.wav",
  });
  deliverTaskNotification(platform, {
    taskId: "t8",
    status: "completed",
    title: "Muted explicit",
    body: "Finished",
    playSound: true,
    soundChoice: "none",
  });
  const entries = useNotificationCenterStore.getState().entries;
  assert.deepEqual(
    entries.map((entry) => [entry.taskId, entry.kind, entry.source]),
    [
      ["t8", "completed", "task"],
      ["t7", "completed", "task"],
      ["t5", "failed", "pullRequestWatch"],
      ["t4", "elicitation_request", "task"],
      ["t3", "permission_request", "task"],
      ["t2", "failed", "task"],
      ["t1", "completed", "task"],
    ],
  );
  // The system notification is still requested for every payload, with resolved sound choices.
  assert.deepEqual(
    shown.map((item) => [item.taskId, item.playSound, item.soundChoice]),
    [
      ["t1", true, "default"],
      ["t2", true, "classic"],
      ["t3", false, "none"],
      ["t4", true, "default"],
      ["t5", true, "default"],
      ["t6", true, "default"],
      ["t7", true, "file:12345678-1234-1234-1234-1234567890ab.wav"],
      ["t8", false, "none"],
    ],
  );
  assert.equal(countUnreadNotifications(entries), 7);
});

test("the master switch and Never levels are respected; Background still records", () => {
  reset({ enabled: false, levels: { ...DEFAULT_NOTIFICATION_PREFERENCES.levels } });
  deliverTaskNotification(null, { taskId: "t1", status: "completed", title: "Done", body: "" });
  assert.equal(useNotificationCenterStore.getState().entries.length, 0);

  const levels = { ...DEFAULT_NOTIFICATION_PREFERENCES.levels, taskFinished: "never" as const };
  reset({ enabled: true, levels });
  deliverTaskNotification(null, { taskId: "t1", status: "completed", title: "Done", body: "" });
  deliverTaskNotification(null, { taskId: "t2", status: "failed", title: "Failed", body: "" });
  assert.deepEqual(useNotificationCenterStore.getState().entries.map((entry) => entry.taskId), ["t2"]);
  assert.equal(levels.error, "background");
  assert.equal(shouldRecordNotification("failed", { enabled: true, levels }), true);
});

test("duplicates by request id and within five seconds are recorded once; the list is capped", () => {
  reset();
  const store = useNotificationCenterStore.getState();
  const approval = { taskId: "t1", status: "permission_request" as const, requestId: "r1", title: "A", body: "B" };
  assert.ok(store.record(approval, { source: "task", now: 1_000 }));
  assert.equal(store.record({ ...approval, title: "From the index" }, { source: "task", now: 60_000 }), null);
  const done = { taskId: "t2", status: "completed" as const, title: "Task finished", body: "x" };
  assert.ok(store.record(done, { source: "task", now: 10_000 }));
  assert.equal(store.record(done, { source: "task", now: 12_000 }), null);
  assert.ok(store.record(done, { source: "task", now: 20_000 }));

  reset();
  for (let index = 0; index < NOTIFICATION_CENTER_MAX_ENTRIES + 5; index += 1) {
    useNotificationCenterStore
      .getState()
      .record({ taskId: `t${index}`, status: "completed", title: "Done", body: "" }, { source: "task", now: index });
  }
  const entries = useNotificationCenterStore.getState().entries;
  assert.equal(entries.length, NOTIFICATION_CENTER_MAX_ENTRIES);
  assert.equal(entries[0]!.taskId, `t${NOTIFICATION_CENTER_MAX_ENTRIES + 4}`);
  assert.equal(formatUnreadBadge(countUnreadNotifications(entries)), "99+");
  assert.equal(formatUnreadBadge(7), "7");
});

test("mark read, mark all read and clear", () => {
  reset();
  const store = useNotificationCenterStore.getState();
  const first = store.record({ taskId: "t1", status: "completed", title: "A", body: "" }, { source: "task", now: 1 })!;
  store.record({ taskId: "t2", status: "failed", title: "B", body: "" }, { source: "task", now: 2 });
  useNotificationCenterStore.getState().markRead(first.id);
  assert.equal(countUnreadNotifications(useNotificationCenterStore.getState().entries), 1);
  useNotificationCenterStore.getState().markAllRead();
  assert.equal(countUnreadNotifications(useNotificationCenterStore.getState().entries), 0);
  useNotificationCenterStore.getState().clear();
  assert.deepEqual(useNotificationCenterStore.getState().entries, []);
});

test("opening an entry goes through the registered notification click handler", () => {
  assert.equal(requestOpenTaskFromNotification("t1"), false);
  const opened: string[] = [];
  const dispose = onOpenTaskFromNotificationRequest((taskId) => opened.push(taskId));
  assert.equal(requestOpenTaskFromNotification("t9"), true);
  dispose();
  assert.equal(requestOpenTaskFromNotification("t10"), false);
  assert.deepEqual(opened, ["t9"]);
});

test("the Notifications command is a window command with a conflict-free default", () => {
  assert.equal(isWindowShortcutCommandId("openNotificationCenter"), true);
  assert.deepEqual(getDefaultShortcutBindings("openNotificationCenter"), ["CmdOrCtrl+Shift+k"]);
  assert.equal(checkShortcutBindingConflict("openNotificationCenter", "CmdOrCtrl+Shift+k"), null);
  const users = SHORTCUT_COMMANDS.filter((entry) => entry.defaultBindings.includes("CmdOrCtrl+Shift+k"));
  assert.deepEqual(users.map((entry) => entry.id), ["openNotificationCenter"]);
  for (const id of [
    "settings.shortcuts.command.openNotificationCenter",
    "quickPick.command.openNotificationCenter",
    "notificationCenter.title",
    "notificationCenter.buttonLabel",
    "notificationCenter.markAllRead",
    "notificationCenter.clear",
    "notificationCenter.empty",
  ]) {
    assert.ok(enUS[id], id);
  }
});
