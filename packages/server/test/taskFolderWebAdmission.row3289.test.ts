// Run with: pnpm exec tsx --test packages/server/test/taskFolderWebAdmission.row3289.test.ts
// Row 3289 (specs/multi-folder-projects.md, "Web and phone clients"): the replayable web RPC connection has no
// task-operation authority, so no task-folder write on the System service reaches the service from it.
import assert from "node:assert/strict";
import test from "node:test";
import type { IServerChannel } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import { TASK_FOLDER_SYSTEM_WRITES, webRpcAdmission } from "../src/webRpcAdmission.js";

function admit(options?: Parameters<typeof webRpcAdmission>[1]) {
  const channels = new Map<string, IServerChannel>();
  const calls: string[] = [];
  const web = webRpcAdmission({ registerChannel: (name, channel) => channels.set(name, channel) }, options);
  web.registerChannel(ServiceChannels.System, {
    listen: () => assert.fail("no events"),
    call: async <T>(_ctx: string, method: string) => {
      calls.push(method);
      return true as T;
    },
  });
  return { system: channels.get(ServiceChannels.System)!, calls };
}

const target = { workspacePath: "/tmp/project" };

test("an unscoped public-web client is refused every task-folder write before the System service runs", async () => {
  const { system, calls } = admit();
  for (const method of TASK_FOLDER_SYSTEM_WRITES) {
    await assert.rejects(system.call("", method, [{ ...target, commandHash: "a".repeat(64), confirm: true }]), /task-operation/u, method);
  }
  // Fails closed for a task-folder method added later and not listed.
  await assert.rejects(system.call("", "renameTaskFolder", [target]), /task-operation/u);
  assert.deepEqual(calls, [], "the service never ran");
  // Reading stays available, and other System methods keep their routing.
  await system.call("", "getTaskFolders", [target]);
  await system.call("", "getProjectFolders", [target]);
  assert.deepEqual(calls, ["getTaskFolders", "getProjectFolders"]);
});

test("a verified OrvletMac loopback web session is limited the same way for task folders", async () => {
  const { system, calls } = admit({
    session: {
      nativeMacHostEnabled: true,
      listenHost: "127.0.0.1",
      listenPort: 4100,
      origin: "http://127.0.0.1:4100",
      host: "127.0.0.1:4100",
      hasVerifiedHttpOnlySessionCookie: true,
    },
  });
  await assert.rejects(system.call("", "approveTaskFolderLayout", [{ ...target, commandHash: "a".repeat(64), confirm: true }]), /task-operation/u);
  await assert.rejects(system.call("", "createTaskFolder", [{ ...target, taskId: "t" }]), /task-operation/u);
  await system.call("", "getTaskFolders", [target]);
  assert.deepEqual(calls, ["getTaskFolders"]);
});
