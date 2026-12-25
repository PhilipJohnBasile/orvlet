// An automation bound to an existing task (a heartbeat on that thread) delivers its prompt into that
// task (specs/scheduled-tasks.md; packages/desktop/src/host/cronRunTask.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { hostCronRunMessageSchema } from "../packages/shared/src/validation.ts";
import type { TraceId } from "../packages/shared/src/index.ts";
import { deliverCronRunPrompt } from "../packages/desktop/src/host/cronRunTask.ts";

/**
 * A task store with the lifecycle rules the Host relies on: prompts only reach an active task, a
 * resumed task keeps its transcript, and a created task starts empty.
 */
function taskStore() {
  const tasks = new Map<string, { active: boolean; transcript: string[]; config: unknown[] }>();
  tasks.set("task-existing", { active: false, transcript: ["user: earlier question", "assistant: earlier answer"], config: [] });
  const calls: string[] = [];
  let created = 0;
  const service = {
    async createTask(input: { workspacePath: string }) {
      calls.push(`createTask:${input.workspacePath}`);
      const taskId = `task-new-${++created}`;
      tasks.set(taskId, { active: true, transcript: [], config: [] });
      return { taskId } as never;
    },
    async resumeTask(input: { taskId: string }) {
      calls.push(`resumeTask:${input.taskId}`);
      const task = tasks.get(input.taskId);
      if (!task) throw new Error(`No task ${input.taskId}`);
      task.active = true;
      return {} as never;
    },
    async setAutomationSessionConfig(input: { taskId: string; modelSelection: unknown; mode?: string }) {
      calls.push(`setAutomationSessionConfig:${input.taskId}`);
      tasks.get(input.taskId)!.config.push({ model: input.modelSelection, mode: input.mode });
      return {} as never;
    },
    async setConfigOption(input: { taskId: string; configId: string }) {
      calls.push(`setConfigOption:${input.taskId}:${input.configId}`);
      return {} as never;
    },
    async sendPrompt(input: { taskId: string; content: string; traceId: string }) {
      calls.push(`sendPrompt:${input.taskId}:${input.traceId}`);
      const task = tasks.get(input.taskId);
      if (!task?.active) throw new Error(`Task ${input.taskId} is not active`);
      task.transcript.push(`user: ${input.content}`);
      return {} as never;
    },
  };
  return { service, tasks, calls };
}

const modelSelection = { providerId: "local", modelId: "qwen", options: { reasoningLevel: "low" } } as const;

test("a scheduled run bound to an existing task delivers its prompt into that task", async () => {
  // The dispatch request as the scheduler posts it and the Host parses it.
  const message = hostCronRunMessageSchema.parse({
    type: "cron-run",
    automationId: "heartbeat",
    runId: "heartbeat:1790000000000",
    workspacePath: "/work/project",
    prompt: "Check the build and report",
    targetTaskId: "task-existing",
    mode: "agent",
  });
  const { service, tasks, calls } = taskStore();
  const readyTasks: string[] = [];
  const result = await deliverCronRunPrompt({
    orvletTaskService: service as never,
    automationId: message.automationId,
    workspacePath: message.workspacePath,
    targetTaskId: message.targetTaskId,
    mode: message.mode as never,
    traceId: message.runId as TraceId,
    modelSelection: modelSelection as never,
    prompt: message.prompt,
    onTaskReady: ({ taskId }) => readyTasks.push(taskId),
  });

  assert.deepEqual(result, { taskId: "task-existing", existing: true });
  assert.deepEqual(readyTasks, ["task-existing"]);
  assert.equal(tasks.size, 1, "no task was created");
  assert.deepEqual(tasks.get("task-existing")!.transcript, [
    "user: earlier question",
    "assistant: earlier answer",
    "user: Check the build and report",
  ]);
  assert.deepEqual(tasks.get("task-existing")!.config, [{ model: modelSelection, mode: "agent" }]);
  // Resumed and configured before the prompt; the prompt uses the run's trace ID.
  assert.deepEqual(calls, [
    "resumeTask:task-existing",
    "setAutomationSessionConfig:task-existing",
    "sendPrompt:task-existing:heartbeat:1790000000000",
  ]);
});

test("an unbound run starts a new task and a missing bound task fails the run", async () => {
  const { service, tasks, calls } = taskStore();
  const result = await deliverCronRunPrompt({
    orvletTaskService: service as never,
    automationId: "daily",
    workspacePath: "/work/project",
    traceId: "daily:1" as TraceId,
    modelSelection: modelSelection as never,
    prompt: "Summarize yesterday",
  });
  assert.deepEqual(result, { taskId: "task-new-1", existing: false });
  assert.deepEqual(tasks.get("task-new-1")!.transcript, ["user: Summarize yesterday"]);
  assert.deepEqual(tasks.get("task-existing")!.transcript.length, 2);
  assert.deepEqual(calls, ["createTask:/work/project", "sendPrompt:task-new-1:daily:1"]);

  await assert.rejects(
    deliverCronRunPrompt({
      orvletTaskService: service as never,
      automationId: "heartbeat",
      workspacePath: "/work/project",
      targetTaskId: "task-deleted",
      traceId: "heartbeat:2" as TraceId,
      modelSelection: modelSelection as never,
      prompt: "ping",
    }),
    /No task task-deleted/,
  );
  assert.equal(tasks.size, 2, "a missing bound task never falls back to a new task");
});
