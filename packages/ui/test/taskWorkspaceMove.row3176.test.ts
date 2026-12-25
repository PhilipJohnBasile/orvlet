import assert from "node:assert/strict";
import test from "node:test";
import { moveTaskToOpenWorkspace } from "../src/app-control/taskWorkspaceMove.js";
import { runAppControlCommand } from "../src/app-control/appControlCommands.js";

test("window routing resolves exact remote identity and preserves the actual endpoint lease", async () => {
  const source = {
    workspacePath: "/work/a",
    workspaceIdentity: "remote:docker:one:/work/a",
    remoteSessionId: "lease-one",
  };
  const destination = {
    workspacePath: "/work/b",
    workspaceIdentity: "remote:docker:one:/work/b",
    endpointKey: "lease-one",
    label: "B",
    isNoProject: false,
  };
  const calls: unknown[] = [];
  const service = {
    moveTaskWorkspace: async (params: any) => {
      calls.push(params);
      return { taskId: params.taskId, ...params.destination };
    },
  } as never;
  const result = await moveTaskToOpenWorkspace(
    service,
    source,
    "task-a",
    destination.workspaceIdentity,
    [destination],
  );
  assert.equal(result.workspaceIdentity, destination.workspaceIdentity);
  assert.deepEqual(calls, [
    {
      taskId: "task-a",
      source,
      destination: {
        workspacePath: "/work/b",
        workspaceIdentity: destination.workspaceIdentity,
        remoteSessionId: "lease-one",
      },
    },
  ]);
  await assert.rejects(
    moveTaskToOpenWorkspace(service, source, "task-a", "/work/b", [destination]),
    /exact destination/u,
  );
  await moveTaskToOpenWorkspace(service, source, "task-a", destination.workspaceIdentity, [{ ...destination, endpointKey: "lease-two" }]);
  await assert.rejects(moveTaskToOpenWorkspace(service, source, "task-a", destination.workspaceIdentity, [destination], "remote:docker:other:/work/a"), /source workspace changed/u);
  assert.equal(calls.length, 2);
});

test("read-only window refuses transfer and drain before invoking a write callback", async () => {
  let calls = 0;
  const host = {
    readOnlyReason: "Workspace unavailable",
    moveTask: async () => {
      calls++;
    },
    drainTaskQueue: async () => {
      calls++;
    },
  } as never;
  for (const command of [
    { kind: "move_task", taskId: "a", workspace: "/work/b" },
    { kind: "drain_task_queue", taskId: "a", mode: "send" },
  ]) {
    const result = await runAppControlCommand(command, host);
    assert.equal(result.ok, false);
  }
  assert.equal(calls, 0);
});
