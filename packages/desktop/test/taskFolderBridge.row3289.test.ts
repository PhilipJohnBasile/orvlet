import assert from "node:assert/strict";
import test from "node:test";
import type { IServerChannel } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared/channels";
import { createTaskWindowReadOnlyLeaseChannelServer } from "../src/host/taskWindowReadOnlyLease.js";
import { handleProjectBridgeMethod, type McpBridgeProjectApproval } from "../src/main/mcpBridge/mcpBridgeProjects.js";

test("a task-folder launch binds approval to the project window, base branch, fetch and cancellation", async () => {
  let windowId = 7;
  let approve = () => false;
  const calls: unknown[] = [];
  const project = { workspace: "/work/team", name: "team", remote: false, noProject: false };
  const deps = {
    relay: {
      windows: () => [1, 7],
      ask: async (id: number, method: string, params: unknown) => {
        calls.push([id, method, params]);
        return { ok: true as const, result: {} };
      },
    },
    workspaces: async () => [{ windowId, workspace: project }],
    confirmProject: async (id: number, prompt: McpBridgeProjectApproval) => {
      assert.equal(id, 7);
      assert.match(prompt.detail, /Base branch stable\. Git will try to fetch this base from origin/u);
      assert.match(prompt.detail, /\/work\/team\/lib/u);
      return approve();
    },
    log: () => undefined,
  };
  const launch = {
    workspace: project.workspace, taskId: "first", branch: "feature/example", baseBranch: "stable",
    startFromOrigin: true, repositories: ["/work/team/lib"],
  };
  const invoke = (signal = new AbortController().signal) =>
    handleProjectBridgeMethod(deps, "taskFolders.create", { ...launch, viaAgent: true }, { name: "Client", version: "1" }, signal);
  await assert.rejects(invoke(), /did not approve/u);
  const cancelled = new AbortController();
  approve = () => { cancelled.abort(); return true; };
  await assert.rejects(invoke(cancelled.signal), /Nobody approved/u);
  approve = () => { windowId = 8; return true; };
  await assert.rejects(invoke(), /window changed/u);
  assert.deepEqual(calls, []);
  windowId = 7;
  approve = () => true;
  await invoke();
  assert.deepEqual(calls, [[7, "taskFolders.create", launch]]);
});

test("the task-window lease rejects a borrowed identity, other paths and all writes", async () => {
  const channels = new Map<string, IServerChannel>();
  const calls: string[] = [];
  const server = createTaskWindowReadOnlyLeaseChannelServer<string>({
    registerChannel: (name, channel) => { channels.set(name, channel); },
  }, { workspacePath: "/work/team" });
  server.registerChannel(ServiceChannels.System, {
    listen: () => assert.fail("no events"),
    call: async <T>(_ctx: string, method: string) => {
      calls.push(method);
      return true as T;
    },
  });
  const system = channels.get(ServiceChannels.System)!;
  await system.call("", "getTaskFolders", { workspacePath: "/work/team" });
  await assert.rejects(system.call("", "getTaskFolders", { workspaceIdentity: "/work/team", workspacePath: "/work/other" }), /own project/u);
  await assert.rejects(system.call("", "getTaskFolders", { workspaceIdentity: "remote:docker:dev:/work/team", workspacePath: "/work/team" }), /own project/u);
  await assert.rejects(system.call("", "removeTaskFolder", { workspacePath: "/work/team", confirm: true }), /read-only/u);
  assert.deepEqual(calls, ["getTaskFolders"]);
});
