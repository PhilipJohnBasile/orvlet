// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/attentionSwitcher.row2045.test.ts
// specs/attention-switcher.md (row 2045): ranking, grouping, remote identity and the notification batch.
import assert from "node:assert/strict";
import test from "node:test";
import { getDefaultShortcutBindings, type OrvletTaskMeta } from "@orvlet/shared";
import enUS from "../src/i18n/locales/en-US.js";
import {
  ATTENTION_SWITCHER_LEVELS,
  buildAttentionSwitcherGroups,
  countTasksNeedingAttention,
  createAttentionNotificationBatcher,
  flattenAttentionSwitcherGroups,
  formatBatchedAttentionMessage,
  resolveAttentionSwitcherLevel,
} from "../src/lib/attentionSwitcher.js";
import { attachTaskListRowActivity } from "../src/v4/taskListRowActivity.js";

function task(partial: Partial<OrvletTaskMeta> & { taskId: string }): OrvletTaskMeta {
  return {
    traceId: `t-${partial.taskId}` as OrvletTaskMeta["traceId"],
    title: partial.taskId,
    workspacePath: "/p/a",
    createdAt: 1,
    updatedAt: 10,
    mode: "build",
    ...partial,
  } as OrvletTaskMeta;
}
const running = (id: string, extra: Partial<OrvletTaskMeta> = {}) =>
  attachTaskListRowActivity(task({ taskId: id, ...extra }), { phase: "running", lastActivityAt: 10, hasBackgroundWork: false });
const failed = (id: string, extra: Partial<OrvletTaskMeta> = {}) =>
  attachTaskListRowActivity(task({ taskId: id, ...extra }), { phase: "error", lastActivityAt: 10, hasBackgroundWork: false });
const waiting = (id: string, extra: Partial<OrvletTaskMeta> = {}) =>
  task({ taskId: id, pendingInteraction: { interactionId: `i-${id}`, kind: "permission" }, ...extra });
const label = (t: OrvletTaskMeta) => t.workspacePath.split("/").at(-1) ?? "";

test("levels: needs input, failed, unread and running; quiet, archived and completed tasks are not listed", () => {
  assert.equal(resolveAttentionSwitcherLevel(waiting("w")), "needs-input");
  assert.equal(resolveAttentionSwitcherLevel(failed("f")), "error");
  assert.equal(resolveAttentionSwitcherLevel(task({ taskId: "u", unreadAt: 5 })), "unread");
  assert.equal(resolveAttentionSwitcherLevel(running("r")), "running");
  assert.equal(resolveAttentionSwitcherLevel(task({ taskId: "idle" })), null);
  assert.equal(resolveAttentionSwitcherLevel({ ...task({ taskId: "a", unreadAt: 5 }), archived: true } as OrvletTaskMeta), null);
  assert.equal(resolveAttentionSwitcherLevel({ ...task({ taskId: "c", unreadAt: 5 }), completedAt: 9 } as OrvletTaskMeta), null);
  assert.deepEqual([...ATTENTION_SWITCHER_LEVELS], ["needs-input", "error", "unread", "running"]);
});

test("groups by project; groups and tasks ordered needs-input, error, unread, running", () => {
  const groups = buildAttentionSwitcherGroups(
    [
      running("a-run"),
      task({ taskId: "a-unread", unreadAt: 3 }),
      failed("a-err"),
      waiting("a-wait"),
      running("b-run", { workspacePath: "/p/b" }),
      failed("b-err", { workspacePath: "/p/b" }),
      waiting("c-wait", { workspacePath: "/p/c", updatedAt: 1 }),
    ],
    { projectLabel: label },
  );
  assert.deepEqual(groups.map((g) => g.projectLabel), ["a", "c", "b"]);
  assert.deepEqual(groups[0]!.tasks.map((t) => t.taskId), ["a-wait", "a-err", "a-unread", "a-run"]);
  assert.deepEqual(groups[2]!.tasks.map((t) => t.taskId), ["b-err", "b-run"]);
  assert.equal(flattenAttentionSwitcherGroups(groups).length, 7);
  assert.equal(countTasksNeedingAttention(groups), 5);
});

test("a remote task with the same path and id is a different task and project", () => {
  const groups = buildAttentionSwitcherGroups(
    [waiting("same"), waiting("same", { workspaceIdentity: "ssh://host/p/a" })],
    { projectLabel: label },
  );
  assert.equal(groups.length, 2);
  assert.equal(new Set(flattenAttentionSwitcherGroups(groups).map((t) => t.key)).size, 2);
});

test("the filter matches title and project", () => {
  const rows = [waiting("deploy"), waiting("lint", { workspacePath: "/p/web" })];
  assert.deepEqual(buildAttentionSwitcherGroups(rows, { projectLabel: label, query: "WEB" }).map((g) => g.projectLabel), ["web"]);
  assert.deepEqual(buildAttentionSwitcherGroups(rows, { projectLabel: label, query: "deploy" })[0]!.tasks.map((t) => t.taskId), ["deploy"]);
  assert.deepEqual(buildAttentionSwitcherGroups(rows, { projectLabel: label, query: "zzz" }), []);
});

test("batcher: unfocused tasks needing attention become one notification; one task keeps its own", () => {
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const fireLiveTimer = () => {
    const [handle, cb] = [...timers.entries()][0]!;
    timers.delete(handle);
    cb();
  };
  const singles: string[] = [];
  const batches: number[] = [];
  let focused = false;
  const batcher = createAttentionNotificationBatcher<{ taskId: string; status: "failed" | "completed" | "permission_request" | "elicitation_request" | "feedback_update" }>({
    isFocused: () => focused,
    setTimer: (cb) => {
      nextTimer += 1;
      timers.set(nextTimer, cb);
      return nextTimer;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    deliverSingle: (item) => singles.push(item.taskId),
    deliverBatch: (count) => batches.push(count),
  });
  assert.equal(batcher.offer({ taskId: "x", status: "completed" }), false, "completed is never held");
  assert.equal(batcher.offer({ taskId: "x", status: "permission_request" }), true);
  fireLiveTimer();
  assert.deepEqual({ singles, batches }, { singles: ["x"], batches: [] });
  batcher.offer({ taskId: "a", status: "permission_request" });
  batcher.offer({ taskId: "b", status: "failed" });
  batcher.offer({ taskId: "b", status: "elicitation_request" });
  assert.equal(timers.size, 1, "one live hold timer; each offer restarts it");
  fireLiveTimer();
  assert.deepEqual(batches, [2]);
  focused = true;
  assert.equal(batcher.offer({ taskId: "c", status: "failed" }), false, "focused windows deliver at once");
  assert.equal(formatBatchedAttentionMessage(3), "3 tasks need your attention");
});

test("the command has a free default binding and English strings", () => {
  assert.deepEqual(getDefaultShortcutBindings("openAttentionSwitcher"), ["CmdOrCtrl+k"]);
  assert.deepEqual(getDefaultShortcutBindings("openCommandCenter"), ["CmdOrCtrl+Shift+p"]);
  for (const id of ["attentionSwitcher.title", "attentionSwitcher.empty", "attentionSwitcher.level.needs-input", "settings.shortcuts.command.openAttentionSwitcher"]) {
    assert.ok((enUS as Record<string, string>)[id], id);
  }
});
