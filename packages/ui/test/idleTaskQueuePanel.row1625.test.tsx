// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/idleTaskQueuePanel.row1625.test.tsx
// specs/idle-time-tasks.md "Interface": the Idle-time tasks panel submits the conditions the user
// chose, lists each task's state with its wait reason and queue position, offers Cancel only before
// the start, Remove always, Open task once a run has a session, loads the runs of started tasks,
// and shows this Mac's current signals.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletAutomation, OrvletAutomationRun } from "@orvlet/shared";
import { IdleTaskQueuePanel, type IdleTaskSubmission } from "../src/settings/IdleTaskQueuePanel.js";

const flush = async () => {
  for (let index = 0; index < 4; index += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
};

function setInput(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof testDom.window.HTMLTextAreaElement
    ? testDom.window.HTMLTextAreaElement.prototype
    : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

function task(id: string, createdAt: number, extra: Partial<OrvletAutomation> = {}): OrvletAutomation {
  return {
    automationId: id,
    title: `Task ${id}`,
    cronExpr: "0 9 20 10 *",
    prompt: "work",
    workspaceKey: "/p",
    workspacePath: "/p",
    locationKind: "local",
    recurring: false,
    runCount: 0,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "idle",
    dispatchAttempts: 0,
    createdAt,
    updatedAt: createdAt,
    mode: "build",
    idleConditions: { idleMinutes: 10, requireAcPower: true },
    ...extra,
  };
}

const run = (outcome: OrvletAutomationRun["outcome"], extra: Partial<OrvletAutomationRun> = {}): OrvletAutomationRun => ({
  runId: "r",
  automationId: "x",
  workspaceKey: "/p",
  trigger: "schedule",
  dispatchStatus: "dispatched",
  outcome,
  sessionId: "session-9",
  attempts: 1,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

test("the panel submits the chosen conditions and lists the queue", async () => {
  const submissions: IdleTaskSubmission[] = [];
  const calls: string[] = [];
  const tasks = [
    task("waiting", 1, { idleWaitReason: "Waiting while another task is running." }),
    task("queued", 2),
    task("done", 3, { runCount: 1, lifecycleStatus: "completed", enabled: false }),
    task("cancelled", 4, { enabled: false, lifecycleStatus: "paused" }),
    task("running", 5, { runCount: 1, lifecycleStatus: "completed", enabled: false, idleConditions: { idleMinutes: 0, requireAcPower: false, allowedHours: { startMinute: 1320, endMinute: 420 }, stopAtWindowEnd: true } }),
  ];
  const doc = testDom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  await act(async () =>
    root.render(
      <IdleTaskQueuePanel
        tasks={tasks}
        runsByTask={{ done: [run("succeeded")], running: [run("running", { sessionId: "session-7", error: undefined })] }}
        projectLabel="project"
        onSubmit={async (submission) => {
          submissions.push(submission);
          return true;
        }}
        onCancel={(id) => calls.push(`cancel:${id}`)}
        onRemove={(id) => calls.push(`remove:${id}`)}
        onOpenTask={(automation, sessionId) => calls.push(`open:${automation.automationId}:${sessionId}`)}
        onLoadRuns={(id) => calls.push(`runs:${id}`)}
        readSignals={async () => ({ idleSeconds: 125, runningTaskCount: 1, onBatteryPower: false, thermalState: "nominal" })}
        refreshKey={1}
      />,
    ),
  );
  await flush();

  assert.match(doc.querySelector("[data-testid=idle-task-signals]")?.textContent ?? "", /idle for 2 minutes, on power, thermal state nominal, 1 task running/u);
  // Runs are loaded for started tasks whose run has not ended (the succeeded run is final).
  assert.deepEqual(calls.filter((call) => call.startsWith("runs:")).sort(), ["runs:cancelled", "runs:running"]);

  const rows = [...doc.querySelectorAll<HTMLElement>("[data-testid=idle-task-row]")];
  const byTitle = (id: string) => rows.find((row) => row.textContent?.includes(`Task ${id}`))!;
  assert.equal(byTitle("waiting").dataset.idleTaskStatus, "waiting");
  assert.match(byTitle("waiting").textContent ?? "", /Waiting · #1 in queue/u);
  assert.match(byTitle("waiting").querySelector("[data-testid=idle-task-wait-reason]")?.textContent ?? "", /another task is running/u);
  assert.match(byTitle("queued").textContent ?? "", /Queued · #2 in queue/u);
  assert.equal(byTitle("done").dataset.idleTaskStatus, "completed");
  assert.equal(byTitle("cancelled").dataset.idleTaskStatus, "cancelled");
  assert.equal(byTitle("running").dataset.idleTaskStatus, "running");
  assert.match(byTitle("running").textContent ?? "", /no input wait · battery allowed · 22:00–07:00, stops at the end/u);
  assert.equal(byTitle("done").querySelector("[data-testid=idle-task-cancel]"), null, "no Cancel after the start");
  assert.equal(byTitle("cancelled").querySelector("[data-testid=idle-task-cancel]"), null);
  assert.equal(byTitle("queued").querySelector("[data-testid=idle-task-open]"), null, "no task before the start");

  await act(async () => byTitle("waiting").querySelector<HTMLButtonElement>("[data-testid=idle-task-cancel]")!.click());
  await act(async () => byTitle("done").querySelector<HTMLButtonElement>("[data-testid=idle-task-remove]")!.click());
  await act(async () => byTitle("done").querySelector<HTMLButtonElement>("[data-testid=idle-task-open]")!.click());
  await act(async () => byTitle("running").querySelector<HTMLButtonElement>("[data-testid=idle-task-open]")!.click());
  assert.deepEqual(calls.filter((call) => !call.startsWith("runs:")), ["cancel:waiting", "remove:done", "open:done:session-9", "open:running:session-7"]);

  // Submitting without a prompt is refused in the form.
  const form = doc.querySelector<HTMLFormElement>("[data-testid=idle-task-form]")!;
  await act(async () => form.querySelector<HTMLButtonElement>("[data-testid=idle-task-submit]")!.click());
  assert.match(doc.querySelector("[data-testid=idle-task-error]")?.textContent ?? "", /Write what the task should do/u);
  assert.equal(submissions.length, 0);

  // Default conditions: idle 10 minutes, on power, Ask before changes.
  await act(async () => setInput(form.querySelector<HTMLTextAreaElement>("[data-testid=idle-task-prompt]")!, "Summarize README.md\nin three bullets"));
  await act(async () => form.querySelector<HTMLButtonElement>("[data-testid=idle-task-submit]")!.click());
  await flush();
  assert.deepEqual(submissions[0], {
    title: "Summarize README.md",
    prompt: "Summarize README.md\nin three bullets",
    mode: "build",
    idleConditions: { idleMinutes: 10, requireAcPower: true },
  });
  assert.equal(form.querySelector<HTMLTextAreaElement>("[data-testid=idle-task-prompt]")!.value, "", "cleared after adding");

  // Allowed hours with a stop at the end, battery allowed.
  await act(async () => form.querySelector<HTMLButtonElement>("[data-testid=idle-task-require-power]")!.click());
  await act(async () => form.querySelector<HTMLButtonElement>("[data-testid=idle-task-limit-hours]")!.click());
  await act(async () => form.querySelector<HTMLButtonElement>("[data-testid=idle-task-stop-at-end]")!.click());
  await act(async () => setInput(form.querySelector<HTMLInputElement>("[data-testid=idle-task-hours-start]")!, "23:30"));
  await act(async () => setInput(form.querySelector<HTMLTextAreaElement>("[data-testid=idle-task-prompt]")!, "Run the long tests"));
  await act(async () => setInput(form.querySelector<HTMLInputElement>("[data-testid=idle-task-title]")!, "Nightly tests"));
  await act(async () => form.querySelector<HTMLButtonElement>("[data-testid=idle-task-submit]")!.click());
  await flush();
  assert.deepEqual(submissions[1], {
    title: "Nightly tests",
    prompt: "Run the long tests",
    mode: "build",
    idleConditions: { idleMinutes: 10, requireAcPower: false, allowedHours: { startMinute: 23 * 60 + 30, endMinute: 7 * 60 }, stopAtWindowEnd: true },
  });

  // Hours that start and end together are refused.
  await act(async () => setInput(form.querySelector<HTMLInputElement>("[data-testid=idle-task-hours-end]")!, "23:30"));
  await act(async () => setInput(form.querySelector<HTMLTextAreaElement>("[data-testid=idle-task-prompt]")!, "x"));
  await act(async () => form.querySelector<HTMLButtonElement>("[data-testid=idle-task-submit]")!.click());
  assert.match(doc.querySelector("[data-testid=idle-task-error]")?.textContent ?? "", /different times/u);
  assert.equal(submissions.length, 2);
  await act(async () => root.unmount());
});

test("without a local project the panel cannot submit", async () => {
  const doc = testDom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  await act(async () =>
    root.render(
      <IdleTaskQueuePanel tasks={[]} runsByTask={{}} onSubmit={async () => true} onCancel={() => {}} onRemove={() => {}} onLoadRuns={() => {}} />,
    ),
  );
  assert.equal(doc.querySelector<HTMLButtonElement>("[data-testid=idle-task-submit]")!.disabled, true);
  assert.match(doc.querySelector("[data-testid=idle-task-empty]")?.textContent ?? "", /No idle-time tasks yet/u);
  assert.equal(doc.querySelector("[data-testid=idle-task-signals]"), null, "no signals line without a reader");
  await act(async () => root.unmount());
});
