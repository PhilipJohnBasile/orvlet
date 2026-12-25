import assert from "node:assert/strict";
import test from "node:test";
import { resolveTaskNotificationTarget } from "../src/root/taskNotificationTarget.js";
import { addOpenTaskForApprovalListener, requestOpenTaskForApproval } from "../src/lib/waitingApprovals.js";

// specs/native-desktop-edges.md: a notification click (and a Handoff continue) carries only the task
// id; the window's sessions indexes decide which project opens.
test("a clicked task is found in the sessions index that lists it", () => {
  assert.deepEqual(
    resolveTaskNotificationTarget("sess_b", {
      indexes: [
        { workspacePath: "/p/default", sessions: [{ sessionId: "sess_a" }] },
        { workspacePath: "/p/project", sessions: [{ sessionId: "sess_b" }] },
      ],
      cachedTasks: [],
    }),
    { taskId: "sess_b", workspacePath: "/p/project" },
  );
});

test("a remote task keeps its workspace identity, never a same-path local project", () => {
  assert.deepEqual(
    resolveTaskNotificationTarget("sess_r", {
      indexes: [
        { workspacePath: "/srv/app", sessions: [] },
        { workspacePath: "/srv/app", workspaceIdentity: "ssh://host/srv/app", sessions: [{ sessionId: "sess_r" }] },
      ],
      cachedTasks: [],
    }),
    { taskId: "sess_r", workspacePath: "/srv/app", workspaceIdentity: "ssh://host/srv/app" },
  );
});

test("the task caches are used when no index lists the task; unknown tasks resolve to nothing", () => {
  assert.deepEqual(
    resolveTaskNotificationTarget("sess_c", {
      indexes: [],
      cachedTasks: [{ taskId: "sess_c", workspacePath: "/p/cached", workspaceIdentity: " " }],
    }),
    { taskId: "sess_c", workspacePath: "/p/cached" },
  );
  assert.equal(resolveTaskNotificationTarget("sess_x", { indexes: [], cachedTasks: [] }), null);
});

test("a task only the controller's task lists know (a No project task while a project is active) is found", () => {
  const controllerTask = (id: string) =>
    id === "sess_np" ? { taskId: "sess_np", workspacePath: "/home/.orvlet/workspace/default" } : undefined;
  assert.deepEqual(
    resolveTaskNotificationTarget("sess_np", {
      indexes: [{ workspacePath: "/p/project", sessions: [{ sessionId: "sess_other" }] }],
      cachedTasks: [],
      controllerTask,
    }),
    { taskId: "sess_np", workspacePath: "/home/.orvlet/workspace/default" },
  );
  // The indexes still win when they list the task.
  assert.deepEqual(
    resolveTaskNotificationTarget("sess_np", {
      indexes: [{ workspacePath: "/p/index", sessions: [{ sessionId: "sess_np" }] }],
      cachedTasks: [],
      controllerTask,
    }),
    { taskId: "sess_np", workspacePath: "/p/index" },
  );
  assert.equal(resolveTaskNotificationTarget("sess_none", { indexes: [], cachedTasks: [], controllerTask }), null);
});

test("a remote task carries its remote session id from the index, the caches and the controller lists", () => {
  assert.deepEqual(
    resolveTaskNotificationTarget("sess_r", {
      indexes: [{ workspacePath: "/srv/app", workspaceIdentity: "ssh://host/srv/app", endpointKey: "remote-7", sessions: [{ sessionId: "sess_r" }] }],
      cachedTasks: [],
    }),
    { taskId: "sess_r", workspacePath: "/srv/app", workspaceIdentity: "ssh://host/srv/app", remoteSessionId: "remote-7" },
  );
  assert.deepEqual(
    resolveTaskNotificationTarget("sess_c", {
      indexes: [],
      cachedTasks: [],
      controllerTask: () => ({ taskId: "sess_c", workspacePath: "/srv/app", workspaceIdentity: "ssh://host/srv/app", remoteSessionId: "remote-8" }),
    }),
    { taskId: "sess_c", workspacePath: "/srv/app", workspaceIdentity: "ssh://host/srv/app", remoteSessionId: "remote-8" },
  );
});

test("the open-task event keeps the remote session id", () => {
  // A window-like event target for Node (the renderer dispatches on window).
  const globals = globalThis as { window?: EventTarget };
  const hadWindow = "window" in globals;
  if (!hadWindow) globals.window = new EventTarget();
  const seen: unknown[] = [];
  const dispose = addOpenTaskForApprovalListener((request) => seen.push(request));
  requestOpenTaskForApproval({ taskId: "t", workspacePath: "/srv/app", workspaceIdentity: "ssh://host/srv/app", remoteSessionId: "remote-7" });
  dispose();
  if (!hadWindow) delete globals.window;
  assert.deepEqual(seen, [{ taskId: "t", workspacePath: "/srv/app", workspaceIdentity: "ssh://host/srv/app", remoteSessionId: "remote-7" }]);
});
