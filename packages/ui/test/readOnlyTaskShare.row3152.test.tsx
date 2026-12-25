import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { TaskShareView } from "@orvlet/shared";
import { ReadOnlyTaskShareDialog } from "../src/task-share/ReadOnlyTaskShareDialog.js";
import {
  READ_ONLY_TASK_SHARE_EVENT,
  requestReadOnlyTaskShare,
} from "../src/task-share/readOnlyShareRequests.js";

const SHARE: TaskShareView = {
  id: "share-1",
  taskId: "task-1",
  title: "Alpha",
  workspace: "/Users/me/alpha",
  remote: false,
  url: "http://127.0.0.1:51234/s/abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLM0123456",
  createdAt: 1,
};

const byTestId = (id: string) => testDom.window.document.querySelector(`[data-testid="${id}"]`);

async function mount(
  share: TaskShareView | null,
  actions: { create: () => void; stop: () => void; copy: (url: string) => void },
) {
  const host = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(host);
  const root = createRoot(host);
  const render = async (current: TaskShareView | null) => {
    await act(async () => {
      root.render(
        <ReadOnlyTaskShareDialog
          open
          onOpenChange={() => undefined}
          taskTitle="Alpha"
          share={current}
          busy={false}
          error={null}
          onCreate={actions.create}
          onStop={actions.stop}
          onCopy={actions.copy}
        />,
      );
    });
  };
  await render(share);
  return { render, root: { unmount: () => act(async () => root.unmount()) } };
}

test("row 3152: the menu event reaches the pane that owns the task", () => {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ taskId?: string; workspace?: string }>).detail;
    if (detail?.taskId === "task-1" && detail.workspace === "/tmp/a") event.preventDefault();
  };
  testDom.window.addEventListener(READ_ONLY_TASK_SHARE_EVENT, handler);
  assert.equal(requestReadOnlyTaskShare("task-1", "/tmp/a"), true);
  assert.equal(requestReadOnlyTaskShare("task-2", "/tmp/a"), false);
  assert.equal(requestReadOnlyTaskShare("task-1", "remote:ssh:box:22:user:/tmp/a"), false);
  testDom.window.removeEventListener(READ_ONLY_TASK_SHARE_EVENT, handler);
});

test("row 3152: consent starts nothing until Create link, and Stop sharing is the revoke control", async () => {
  const calls: string[] = [];
  const actions = {
    create: () => calls.push("create"),
    stop: () => calls.push("stop"),
    copy: (url: string) => calls.push(`copy:${url}`),
  };
  const first = await mount(null, actions);
  try {
    assert.equal(byTestId("read-only-share-url"), null, "no link exists before consent");
    assert.equal(byTestId("read-only-share-create")?.textContent, "Create link");
    assert.equal(calls.length, 0, "opening the sheet starts nothing");
    await act(async () => (byTestId("read-only-share-create") as HTMLElement).click());
    assert.deepEqual(calls, ["create"]);
    await first.render(SHARE);
    assert.equal((byTestId("read-only-share-url") as HTMLInputElement).value, SHARE.url);
    await act(async () => (byTestId("read-only-share-copy") as HTMLElement).click());
    await act(async () => (byTestId("read-only-share-stop") as HTMLElement).click());
    assert.deepEqual(calls, ["create", `copy:${SHARE.url}`, "stop"]);
  } finally {
    await first.root.unmount();
  }
});

test("menu consent binds the exact remote session when an old pane is mounted first", async () => {
  const { useReadOnlyTaskShare } = await import("../src/task-share/useReadOnlyTaskShare.js");
  const created: Array<{ remoteSessionId?: string }> = [];
  const workspace = "remote:ssh:host:22:user:/same";
  const platform = {
    getTaskShareState: async () => ({ shares: [] }),
    createTaskShare: async (input: { remoteSessionId?: string }) => { created.push(input); return { shares: [] }; },
    onTaskShareStateChanged: () => () => {},
  } as unknown as import("@orvlet/shared").IPlatformService;
  function Pane({ remoteSessionId }: { remoteSessionId: string }) {
    return useReadOnlyTaskShare({ sessionId: "same-task", title: "Task", workspacePath: "/same", workspaceIdentity: workspace, remoteSessionId, platform });
  }
  const host = testDom.window.document.createElement("div"); testDom.window.document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<><Pane remoteSessionId="old-session" /><Pane remoteSessionId="new-session" /></>));
    await act(async () => assert.equal(requestReadOnlyTaskShare("same-task", workspace, "absent-session"), false));
    assert.equal(byTestId("read-only-share-dialog"), null);
    await act(async () => assert.equal(requestReadOnlyTaskShare("same-task", workspace, "new-session"), true));
    await act(async () => (byTestId("read-only-share-create") as HTMLButtonElement).click());
    assert.deepEqual(created.map((entry) => entry.remoteSessionId), ["new-session"]);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
