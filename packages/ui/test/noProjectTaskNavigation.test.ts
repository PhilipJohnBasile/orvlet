// Tasks with no project are listed from the window controller's tasks index, not a workspace task
// list cache: Back/Forward and the Agent Manager must know them from there (specs/agent-manager.md,
// workspace identity `workspaceIdentity?.trim() || workspacePath`).
import assert from "node:assert/strict";
import test from "node:test";
import { taskNavigationTargetExists } from "../src/lib/taskNavigationTarget.js";
import {
  getWindowControllerTaskListRegistry,
  listWindowControllerTaskListRegistries,
  MAX_LISTED_TASKS,
} from "../src/v4/windowControllerTaskListRegistry.js";

const entry = { kind: "task" as const, workspacePath: "/home/.orvlet/workspace/default", taskId: "sess_a" };

test("Back keeps a No project task that only the controller tasks index knows", () => {
  assert.equal(taskNavigationTargetExists({ entry, visibleTasks: [], taskMetaByEntityKey: {} }), false);
  assert.equal(
    taskNavigationTargetExists({ entry, visibleTasks: [], taskMetaByEntityKey: {}, controllerTask: { meta: { taskId: "sess_a" } } }),
    true,
  );
});

test("the controller registry finds tasks by workspace identity, never by path alone", async () => {
  let frameListener: ((frame: unknown) => void) | null = null;
  const controller = {
    onDynamicControllerFrame: () => (listener: (frame: unknown) => void) => {
      frameListener = listener;
      return { dispose() {} };
    },
    subscribeControllerV4: async ({ topic }: { topic: string }) => ({ ack: { subscriptionId: topic } }),
    unsubscribeControllerV4: async () => {},
    resyncControllerV4: async () => {},
    listTaskList: async () => ({ items: [], total: 0, hasMore: false }),
  };
  const registry = getWindowControllerTaskListRegistry(controller as never);
  const dispose = registry.subscribe(() => {});
  const row = (workspacePath: string, workspaceIdentity: string | undefined, taskId: string) => ({
    address: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), taskId },
    meta: { taskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
    membership: { pinned: false, archived: false, active: false },
  });
  frameListener!({
    subscriptionId: "tasks",
    topic: "controller/tasks-index",
    logEpoch: "e",
    toSeq: 1,
    payload: {
      kind: "snapshot",
      snapshot: { tasks: [row(entry.workspacePath, undefined, "sess_a"), row("/repo", "ssh://box/repo", "sess_r")] },
    },
  });
  assert.equal(registry.findTask(entry)?.meta.taskId, "sess_a");
  assert.equal(registry.findTask({ workspacePath: "/repo", workspaceIdentity: "ssh://box/repo", taskId: "sess_r" })?.meta.taskId, "sess_r");
  // Same path, no remote identity: a different workspace.
  assert.equal(registry.findTask({ workspacePath: "/repo", taskId: "sess_r" }), undefined);
  // By task id alone (notification clicks): the index row keeps its identity.
  assert.deepEqual(registry.findTaskAddress("sess_r"), { workspacePath: "/repo", workspaceIdentity: "ssh://box/repo", taskId: "sess_r" });
  dispose();
});

test("a task only an answered task list contains is found by id (a No project task while a project is active)", async () => {
  let items: Array<Record<string, string>> = [{ taskId: "sess_np", workspacePath: "/home/.orvlet/workspace/default", title: "Quick math" }];
  const controller = {
    onDynamicControllerFrame: () => () => ({ dispose() {} }),
    subscribeControllerV4: async ({ topic }: { topic: string }) => ({ ack: { subscriptionId: topic } }),
    unsubscribeControllerV4: async () => {},
    resyncControllerV4: async () => {},
    listTaskList: async () => ({ items, total: items.length, hasMore: false }),
  };
  const registry = getWindowControllerTaskListRegistry(controller as never);
  // Looked up only while its task lists are subscribed.
  assert.equal(listWindowControllerTaskListRegistries().includes(registry), false);
  const dispose = registry.subscribe(() => {});
  assert.ok(listWindowControllerTaskListRegistries().includes(registry));
  assert.equal(registry.findTaskAddress("sess_np"), undefined);
  const version = (signature: string) => ({ controllerRevision: 0, taskListVersionSignature: signature });
  await registry.list("timeline", version("v1"), { workspaceScopes: [] } as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(registry.findTaskAddress("sess_np"), { taskId: "sess_np", workspacePath: "/home/.orvlet/workspace/default" });
  assert.equal(registry.findTaskAddress("sess_unknown"), undefined);

  // The same id in another workspace (a remote copy) is kept apart and makes the id ambiguous.
  items = [{ taskId: "sess_np", workspacePath: "/repo", workspaceIdentity: "ssh://box/repo", remoteSessionId: "remote-1", title: "Other" }];
  await registry.list("timeline", version("v2"), { workspaceScopes: [] } as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(registry.findTaskAddress("sess_np"), undefined, "never guesses between two workspaces");

  // Stopping drops the registry and its entries.
  dispose();
  assert.equal(listWindowControllerTaskListRegistries().includes(registry), false);
  assert.equal(registry.findTaskAddress("sess_np"), undefined);
});

test("listed tasks are bounded, oldest first", async () => {
  const items = Array.from({ length: MAX_LISTED_TASKS + 5 }, (_, index) => ({ taskId: `sess_${index}`, workspacePath: "/w", title: "t" }));
  const controller = {
    onDynamicControllerFrame: () => () => ({ dispose() {} }),
    subscribeControllerV4: async ({ topic }: { topic: string }) => ({ ack: { subscriptionId: topic } }),
    unsubscribeControllerV4: async () => {},
    resyncControllerV4: async () => {},
    listTaskList: async () => ({ items, total: items.length, hasMore: false }),
  };
  const registry = getWindowControllerTaskListRegistry(controller as never);
  const dispose = registry.subscribe(() => {});
  await registry.list("all", { controllerRevision: 0, taskListVersionSignature: "v" }, { workspaceScopes: [] } as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(registry.findTaskAddress("sess_0"), undefined, "the oldest entries were dropped");
  assert.equal(registry.findTaskAddress(`sess_${MAX_LISTED_TASKS + 4}`)?.workspacePath, "/w");
  dispose();
});
