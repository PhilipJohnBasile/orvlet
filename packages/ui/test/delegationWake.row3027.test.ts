import assert from "node:assert/strict";
import test from "node:test";
import type { DelegationRecord } from "@orvlet/shared/peer-environments";
import {
  delegationWakeMessage,
  wakeDelegatedTask,
  type DelegationWakeTaskService,
} from "../src/app-control/useDelegationWake.js";

const base = { id: "d1", parentTaskId: "t1", linkId: "e1", prompt: "Summarise the repo", createdAt: 1, updatedAt: 2, delivered: false } as const;
const done = { ...base, state: "done", result: "three packages" } as DelegationRecord;

test("row 3027: the wake message carries the result, or the failure reason", () => {
  assert.match(delegationWakeMessage(done, "Studio Mac"), /finished[\s\S]*Result:\nthree packages/u);
  const failed = delegationWakeMessage({ ...base, state: "failed", failure: "The link was revoked." }, "Studio Mac");
  assert.match(failed, /did not finish/u);
  assert.match(failed, /Reason: The link was revoked\./u);
});

test("row 3027: the parent is resumed before the wake is sent, so the wake works after a restart", async () => {
  const calls: string[] = [];
  let resumed = false;
  const taskService = {
    async resumeTask(input: { taskId: string; workspacePath: string }) {
      calls.push(`resume:${input.taskId}@${input.workspacePath}`);
      resumed = true;
      return {} as never;
    },
    async sendPrompt(input: { taskId: string; content: string }) {
      calls.push(`send:${input.taskId}`);
      assert.equal(resumed, true, "the parent session target is loaded before the wake is routed");
      assert.match(input.content, /WAKE-DONE/u);
    },
  } as unknown as DelegationWakeTaskService;
  await wakeDelegatedTask({
    taskService,
    record: { ...done, result: "WAKE-DONE" },
    machineName: "Studio Mac",
    workspacePath: "/work/app",
    traceId: "trace-1" as never,
  });
  assert.deepEqual(calls, ["resume:t1@/work/app", "send:t1"]);
});

test("row 3027: a resume failure still tries the send, and a send failure is not reported as delivered", async () => {
  const calls: string[] = [];
  let sendFailed = false;
  const taskService = {
    async resumeTask() {
      calls.push("resume");
      throw new Error("the session could not be loaded");
    },
    async sendPrompt() {
      calls.push("send");
      if (sendFailed) throw new Error("the task is not live");
    },
  } as unknown as DelegationWakeTaskService;
  await wakeDelegatedTask({ taskService, record: done, machineName: "Studio Mac", workspacePath: "/work/app", traceId: "trace-1" as never });
  assert.deepEqual(calls, ["resume", "send"]);
  sendFailed = true;
  await assert.rejects(
    wakeDelegatedTask({ taskService, record: done, machineName: "Studio Mac", workspacePath: "/work/app", traceId: "trace-2" as never }),
    /the task is not live/u,
  );
});
