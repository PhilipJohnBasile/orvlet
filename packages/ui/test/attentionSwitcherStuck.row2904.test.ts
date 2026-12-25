// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/attentionSwitcherStuck.row2904.test.ts
// specs/attention-switcher.md "Stuck and stale work" (row 2904).
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletTaskMeta } from "@orvlet/shared";
import {
  buildAttentionSwitcherGroups,
  listStuckTasks,
  resolveStuckNote,
  STALE_RUNNING_MINUTES,
  STUCK_WAITING_MINUTES,
} from "../src/lib/attentionSwitcher.js";
import { attachTaskListRowActivity } from "../src/v4/taskListRowActivity.js";

const MIN = 60_000;
const NOW = 1_000 * MIN;
function task(taskId: string, extra: Partial<OrvletTaskMeta>): OrvletTaskMeta {
  return { traceId: `t-${taskId}`, taskId, title: taskId, workspacePath: "/p/a", createdAt: 1, updatedAt: 10, mode: "build", ...extra } as OrvletTaskMeta;
}
const waiting = (id: string, ageMin: number) =>
  task(id, { updatedAt: NOW - ageMin * MIN, pendingInteraction: { interactionId: `i-${id}`, kind: "permission" } });
const running = (id: string, ageMin: number) =>
  attachTaskListRowActivity(task(id, { updatedAt: NOW - ageMin * MIN }), { phase: "running", lastActivityAt: NOW - ageMin * MIN, hasBackgroundWork: false });

test("a task waiting on the user for 30 minutes is STUCK with one line saying what unblocks it", () => {
  assert.equal(resolveStuckNote("needs-input", NOW - (STUCK_WAITING_MINUTES - 1) * MIN, NOW), null);
  const note = resolveStuckNote("needs-input", NOW - 47 * MIN, NOW);
  assert.equal(note?.kind, "stuck");
  assert.equal(note?.text, "STUCK 47 min: waiting for you. Approve, deny or answer to unblock it.");
});

test("a task that ran four hours with no update is flagged as held, a fresh one is not", () => {
  assert.equal(resolveStuckNote("running", NOW - (STALE_RUNNING_MINUTES - 1) * MIN, NOW), null);
  const note = resolveStuckNote("running", NOW - 5 * 60 * MIN, NOW);
  assert.equal(note?.kind, "held");
  assert.match(note?.text ?? "", /^Held 5 h: running with no update\. .*stop it/u);
  assert.equal(resolveStuckNote("unread", NOW - 999 * MIN, NOW), null);
  assert.equal(resolveStuckNote("error", NOW - 999 * MIN, NOW), null);
});

test("the switcher lists the stuck and held tasks, longest first, with their notes", () => {
  const groups = buildAttentionSwitcherGroups([waiting("short", 5), waiting("old", 90), running("fresh", 3), running("long", 300)], {
    projectLabel: () => "a",
    now: NOW,
  });
  assert.deepEqual(listStuckTasks(groups).map((t) => t.taskId), ["long", "old"]);
  assert.equal(listStuckTasks(groups)[1]!.stuck?.kind, "stuck");
});
