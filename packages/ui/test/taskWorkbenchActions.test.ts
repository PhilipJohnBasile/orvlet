import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addTaskWorkbenchActionListener,
  requestTaskWorkbenchAction,
} from "../src/task-context/taskWorkbenchActions.js";

test("task controls reach one owner and never cross identical paths on different hosts", () => {
  const original = globalThis.window;
  Object.assign(globalThis, { window: new EventTarget() });
  try {
    const local = { sessionId: "same-task", workspacePath: "/project" };
    const remote = {
      ...local,
      workspaceIdentity: "ssh:host-a:/project",
      remoteSessionId: "connection-a",
    };
    const calls: string[] = [];
    const stops = [
      addTaskWorkbenchActionListener(local, () => {
        calls.push("local");
        return true;
      }),
      addTaskWorkbenchActionListener(remote, () => {
        calls.push("remote");
        return true;
      }),
      addTaskWorkbenchActionListener(remote, () => {
        calls.push("duplicate-pane");
        return true;
      }),
    ];
    assert.equal(requestTaskWorkbenchAction("outputs", remote), true);
    assert.deepEqual(calls, ["remote"]);
    assert.equal(
      requestTaskWorkbenchAction("attach", { ...remote, remoteSessionId: "connection-b" }),
      false,
    );
    assert.equal(
      requestTaskWorkbenchAction("review", { ...remote, workspaceIdentity: "ssh:host-b:/project" }),
      false,
    );
    assert.equal(
      requestTaskWorkbenchAction("fork", { ...local, sessionId: "another-task" }),
      false,
    );
    assert.equal(requestTaskWorkbenchAction("review", { ...local, workspaceIdentity: "  " }), true);
    assert.deepEqual(calls, ["remote", "local"]);
    stops.forEach((stop) => stop());
    assert.equal(requestTaskWorkbenchAction("outputs", remote), false);
  } finally {
    Object.assign(globalThis, { window: original });
  }
});

test("refused and malformed controls neither claim nor replay actions", () => {
  const original = globalThis.window;
  Object.assign(globalThis, { window: new EventTarget() });
  try {
    const target = { sessionId: "task", workspacePath: "/project" };
    let calls = 0;
    assert.equal(requestTaskWorkbenchAction("attach", target), false);
    const stop = addTaskWorkbenchActionListener(target, () => {
      calls++;
      return false;
    });
    assert.equal(calls, 0, "requests are not replayed when a pane mounts");
    const malformed = new CustomEvent("orvlet:task-workbench-action", {
      detail: { action: "attach", target: { ...target, workspaceIdentity: 9 } },
      cancelable: true,
    });
    window.dispatchEvent(malformed);
    assert.equal(malformed.defaultPrevented, false);
    assert.equal(calls, 0);
    assert.equal(requestTaskWorkbenchAction("attach", target), false);
    assert.equal(calls, 1);
    stop();
  } finally {
    Object.assign(globalThis, { window: original });
  }
});

test("plugin preparation belongs to the current composer and validates structured mentions", () => {
  const original = globalThis.window;
  Object.assign(globalThis, { window: new EventTarget() });
  try {
    const target = { sessionId: "current-chat", workspacePath: "/project" };
    const mention = {
      id: "plugin:demo",
      category: "plugins" as const,
      label: "Demo",
      value: "demo",
      markdown: "[@Demo](plugin://demo)",
    };
    const received: unknown[] = [];
    const stop = addTaskWorkbenchActionListener(target, (action, prepared) => {
      if (action !== "prepare-plugin") return false;
      received.push(prepared);
      return true;
    });
    assert.equal(
      requestTaskWorkbenchAction("prepare-plugin", { ...target, sessionId: "other" }, mention),
      false,
    );
    assert.equal(requestTaskWorkbenchAction("prepare-plugin", target), false);
    assert.equal(
      requestTaskWorkbenchAction("prepare-plugin", target, { ...mention, markdown: "send now" }),
      false,
    );
    assert.equal(received.length, 0);
    assert.equal(requestTaskWorkbenchAction("prepare-plugin", target, mention), true);
    assert.deepEqual(received, [{ ...mention, data: { pluginId: "demo" } }]);
    stop();
    assert.equal(requestTaskWorkbenchAction("prepare-plugin", target, mention), false);
    const stopLater = addTaskWorkbenchActionListener(target, () => {
      throw new Error("No deferred insertion");
    });
    stopLater();
  } finally {
    Object.assign(globalThis, { window: original });
  }
});
