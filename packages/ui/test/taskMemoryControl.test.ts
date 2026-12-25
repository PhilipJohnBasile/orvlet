import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import {
  addTaskMemoryListener,
  requestSetTaskMemory,
  taskMemoryKey,
  useTaskMemoryStateStore,
} from "../src/v4/taskMemoryRequests.js";

const alpha = { workspacePath: "/same/path", workspaceIdentity: "ssh:alpha", taskId: "same-id" };
const beta = { ...alpha, workspaceIdentity: "ssh:beta" };

test("memory projections isolate same-path remote tasks and release only their own lease", () => {
  const store = useTaskMemoryStateStore.getState();
  const a1 = store.attach(alpha, { enabled: true });
  const a2 = store.attach(alpha, { enabled: true });
  const b = store.attach(beta, { enabled: false });
  try {
    assert.notEqual(taskMemoryKey(alpha), taskMemoryKey(beta));
    assert.equal(
      taskMemoryKey({ ...alpha, workspaceIdentity: " ssh:alpha " }),
      taskMemoryKey(alpha),
    );
    assert.equal(
      taskMemoryKey({ ...alpha, workspaceIdentity: "  " }),
      taskMemoryKey({ ...alpha, workspaceIdentity: undefined }),
    );
    assert.equal(useTaskMemoryStateStore.getState().byTaskKey[taskMemoryKey(alpha)]?.enabled, true);
    assert.equal(useTaskMemoryStateStore.getState().byTaskKey[taskMemoryKey(beta)]?.enabled, false);
    a1();
    a1();
    assert.equal(useTaskMemoryStateStore.getState().byTaskKey[taskMemoryKey(alpha)]?.enabled, true);
    a2();
    assert.equal(useTaskMemoryStateStore.getState().byTaskKey[taskMemoryKey(alpha)], undefined);
    assert.equal(useTaskMemoryStateStore.getState().byTaskKey[taskMemoryKey(beta)]?.enabled, false);
  } finally {
    a1();
    a2();
    b();
  }
});

test("memory requests route by workspace and session once across split panes", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
  const calls: string[] = [];
  const a = addTaskMemoryListener(alpha, () => calls.push("alpha"));
  const b1 = addTaskMemoryListener(beta, () => calls.push("beta-one"));
  const b2 = addTaskMemoryListener(beta, () => calls.push("beta-two"));
  try {
    assert.equal(requestSetTaskMemory({ ...beta, enabled: true }), true);
    assert.deepEqual(calls, ["beta-one"]);
    b1();
    assert.equal(requestSetTaskMemory({ ...beta, enabled: false }), true);
    assert.deepEqual(calls, ["beta-one", "beta-two"]);
    a();
    assert.equal(requestSetTaskMemory({ ...alpha, enabled: false }), false);
  } finally {
    a();
    b1();
    b2();
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("pane controller leaves checkbox runtime-owned and ignores late replies after a target switch", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "CustomEvent",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  const { createRoot } = await import("react-dom/client");
  const { useTaskMemoryControl } = await import("../src/v4/useTaskMemoryControl.js");
  const pending: Array<(ack: { status: string; message?: string }) => void> = [];
  const calls: string[] = [];
  const dispatch = async (
    _type: "setTaskMemory",
    _payload: { enabled: boolean },
    sessionId: string,
  ) => {
    calls.push(sessionId);
    return new Promise<{ status: string; message?: string }>((resolve) => pending.push(resolve));
  };
  function Pane({ identity, enabled }: { identity: string; enabled: boolean | undefined }) {
    useTaskMemoryControl({
      workspacePath: alpha.workspacePath,
      workspaceIdentity: identity,
      sessionId: alpha.taskId,
      enabled,
      dispatchCommand: dispatch,
    });
    return null;
  }
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () =>
      root.render(createElement(Pane, { identity: alpha.workspaceIdentity, enabled: true })),
    );
    await act(async () => {
      assert.equal(requestSetTaskMemory({ ...alpha, enabled: false }), true);
    });
    assert.deepEqual(calls, [alpha.taskId]);
    assert.equal(
      useTaskMemoryStateStore.getState().byTaskKey[taskMemoryKey(alpha)]?.enabled,
      true,
      "ack never becomes a checkbox projection",
    );
    await act(async () =>
      root.render(createElement(Pane, { identity: beta.workspaceIdentity, enabled: false })),
    );
    await act(async () => pending[0]!({ status: "failed", message: "STALE-ALPHA-FAILURE" }));
    assert.doesNotMatch(dom.window.document.body.textContent ?? "", /STALE-ALPHA/);
    assert.equal(dom.window.document.getElementById("orvlet-toast-host"), null);
    assert.equal(useTaskMemoryStateStore.getState().byTaskKey[taskMemoryKey(alpha)], undefined);
    assert.equal(useTaskMemoryStateStore.getState().byTaskKey[taskMemoryKey(beta)]?.enabled, false);
    await act(async () =>
      root.render(createElement(Pane, { identity: beta.workspaceIdentity, enabled: undefined })),
    );
    assert.equal(
      requestSetTaskMemory({ ...beta, enabled: true }),
      false,
      "unavailable memory has no dispatch listener",
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
