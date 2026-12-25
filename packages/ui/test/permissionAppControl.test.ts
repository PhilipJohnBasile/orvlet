import assert from "node:assert/strict";
import test from "node:test";
import { appControlToolGroup } from "@orvlet/shared";
import { describeAppControlRequest } from "../src/lib/permissionAppControl.js";

test("worker archive approval describes the manual action and names its direct task", () => {
  const request = describeAppControlRequest("app_archive_worker", {
    task_id: "worker-17",
    project: "orvlet",
  });

  assert.equal(appControlToolGroup("app_archive_worker"), "tasks");
  assert.equal(request.highRisk, true, "archive still requires a fresh approval");
  assert.equal(request.action.id, "permission.action.appControl.archiveTask");
  assert.equal(request.title.id, "permission.title.appControl.archiveTask");
  assert.deepEqual(
    request.targets.map((entry) => entry.value),
    [
      "worker-17",
      "Manually archive this direct worker task; completion and workflow gates are not required",
    ],
  );
  assert.doesNotMatch(String(request.targets[1]?.value), /gates are resolved|task is complete/u);
});

// Row 3176 (specs/app-control-tools.md "Task-control tools"): the config-change sheet names the
// task and shows exactly the model and mode it would set.
test("app_set_task_config approval names the task and exactly what would change", () => {
  const request = describeAppControlRequest("app_set_task_config", {
    task_id: "task-7",
    project: "orvlet",
    model: { provider: "anthropic", model: "claude-x", reasoning_level: "high" },
    mode: "edit",
  });
  assert.equal(appControlToolGroup("app_set_task_config"), "tasks");
  assert.equal(request.highRisk, true);
  const values = request.targets.map((entry) => entry.value);
  assert.deepEqual(values, [
    "task-7",
    "model anthropic/claude-x (high) and permission mode edit",
  ]);

  const modeOnly = describeAppControlRequest("app_set_task_config", { task_id: "task-7", mode: "plan" });
  assert.equal(modeOnly.targets.at(-1)?.value, "permission mode plan");
  assert.doesNotMatch(String(modeOnly.targets.at(-1)?.value), /model/u, "a model-only mention never appears for a mode change");
});

// Row 3176 task tags: a tags-only change gets its own action and the sheet shows the exact new list.
test("app_update_task approval describes a tag change and shows the new tags", () => {
  const tagging = describeAppControlRequest("app_update_task", {
    task_id: "task-4",
    project: "orvlet",
    tags: ["release", "now"],
  });
  assert.equal(tagging.action.id, "permission.action.appControl.tagTask");
  assert.equal(tagging.title.id, "permission.title.appControl.tagTask");
  assert.deepEqual(tagging.targets.map((entry) => entry.value), ["task-4", "release, now"]);

  const clearing = describeAppControlRequest("app_update_task", { task_id: "task-4", tags: [] });
  assert.equal(clearing.targets.at(-1)?.value, "(none)", "a clearing sheet says so");

  const mixed = describeAppControlRequest("app_update_task", { task_id: "task-4", pinned: true, tags: ["now"] });
  assert.equal(mixed.action.id, "permission.action.appControl.changeTask", "two changes stay the generic change sheet");
});

test("workspace transfer and composer drain approvals name the exact destination and action", () => {
  const move = describeAppControlRequest("app_move_task", { task_id: "task-a", project: "Source", source_workspace: "remote:docker:one:/work/a", workspace: "remote:docker:one:/work/b" });
  assert.equal(move.highRisk, true);
  assert.equal(move.title.id, "permission.title.appControl.moveTask");
  assert.deepEqual(move.targets.map((entry) => entry.value), ["task-a", "remote:docker:one:/work/a", "remote:docker:one:/work/b"]);
  for (const mode of ["send", "discard"]) {
    const drain = describeAppControlRequest("app_drain_task_queue", { task_id: "task-a", mode });
    assert.equal(drain.highRisk, true);
    assert.match(String(drain.targets.at(-1)?.value), mode === "send" ? /Send.*Join/u : /Discard.*without sending/u);
  }
});
