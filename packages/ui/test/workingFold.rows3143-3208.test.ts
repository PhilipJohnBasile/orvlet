import assert from "node:assert/strict";
import { test } from "node:test";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { isDelegatedBackgroundWork, isDevServerCommand } from "@orvlet/shared/background-work-classification";
import { attachTaskListRowActivity } from "../src/v4/taskListRowActivity.js";
import { isTaskWorking, partitionWorkingTasks } from "../src/sidebar-tasks/taskWorking.js";

function task(id: string, activity: { phase: "running" | "completedSuccess" | "idle"; hasBackgroundWork?: boolean; waiting?: boolean }): OrvletTaskMeta {
  const meta = { taskId: id, title: id, workspacePath: "/w", createdAt: 1, updatedAt: 1, status: "idle" } as unknown as OrvletTaskMeta;
  return attachTaskListRowActivity(meta, {
    phase: activity.phase as never,
    lastActivityAt: 1,
    hasBackgroundWork: activity.hasBackgroundWork ?? false,
    ...(activity.waiting ? { pendingInteractions: { permissionCount: 1, userInputCount: 0 } as never } : {}),
  });
}

test("rows 3143/3208: dev servers do not count as delegated work, other background work does", () => {
  assert.equal(isDevServerCommand("pnpm run dev"), true);
  assert.equal(isDevServerCommand("npx vite --port 5173"), true);
  assert.equal(isDevServerCommand("python3 -m http.server 8000"), true);
  assert.equal(isDevServerCommand("pnpm test --watch=false"), false);
  assert.equal(isDelegatedBackgroundWork({ kind: "bash", status: "running", command: "npm run dev" }), false);
  assert.equal(isDelegatedBackgroundWork({ kind: "bash", status: "running", command: "sleep 600 && echo done" }), true);
  assert.equal(isDelegatedBackgroundWork({ kind: "subagent", status: "running" }), true);
  assert.equal(isDelegatedBackgroundWork({ kind: "monitor", status: "running" }), true);
  assert.equal(isDelegatedBackgroundWork({ kind: "subagent", status: "failed" }), false);
});

test("rows 3143/3208: working tasks fold; finishing, failing or asking returns them", () => {
  const none = new Set<string>();
  assert.equal(isTaskWorking(task("running", { phase: "running" }), none), true);
  assert.equal(isTaskWorking(task("waits", { phase: "completedSuccess", hasBackgroundWork: true }), none), true);
  assert.equal(isTaskWorking(task("done", { phase: "completedSuccess" }), none), false);
  assert.equal(isTaskWorking(task("asks", { phase: "running", waiting: true }), none), false);
  assert.equal(isTaskWorking(task("watched", { phase: "completedSuccess" }), new Set(["watched"])), true);
  const { active, working } = partitionWorkingTasks([task("a", { phase: "completedSuccess" }), task("b", { phase: "running" }), task("c", { phase: "completedSuccess" })], none);
  assert.deepEqual(active.map((entry) => entry.taskId), ["a", "c"]);
  assert.deepEqual(working.map((entry) => entry.taskId), ["b"]);
});
