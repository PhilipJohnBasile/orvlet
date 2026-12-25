import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ITaskOutputService, TaskOutputsRecord } from "@orvlet/services";
import { useTaskContextQueries, type TaskContextQueries } from "../src/task-context/useTaskContextQueries.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("task context queries invalidate same-path remote scopes before late replies and distinguish unavailable/empty/error", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const pending = [deferred<TaskOutputsRecord | null>(), deferred<TaskOutputsRecord | null>()];
  const calls: unknown[] = [];
  const outputService: Pick<ITaskOutputService, "listTaskOutputs"> = {
    listTaskOutputs(request) { calls.push(request); return pending[calls.length - 1]!.promise; },
  };
  let latest: TaskContextQueries | null = null;
  function Probe({ identity, endpoint, enabled = true }: { identity: string; endpoint: string; enabled?: boolean }) {
    latest = useTaskContextQueries({
      scope: { workspacePath: "/project", workspaceIdentity: identity, remoteSessionId: endpoint, sessionId: "same-task" },
      enabled, outputService, refreshKey: "one",
    });
    return <div>{latest.outputs.status}</div>;
  }
  try {
    await act(async () => { root.render(<Probe identity="ssh:a" endpoint="one" />); });
    assert.equal(container.textContent, "loading");
    assert.equal(latest!.workers.status, "unavailable");
    await act(async () => { root.render(<Probe identity="ssh:b" endpoint="two" />); });
    await act(async () => { pending[0]!.resolve({ taskId: "same-task", title: "old", updatedAt: 1, outputs: [{ id: "old", kind: "file", title: "old-owner", source: "write", toolCallId: "c", createdAt: 1 }] }); });
    assert.equal(container.textContent, "loading", "late old-host response is ignored");
    await act(async () => { pending[1]!.resolve(null); });
    assert.deepEqual(latest!.outputs, { status: "ready", value: [] });
    assert.deepEqual(calls, [{ workspaceKey: "ssh:a", taskId: "same-task" }, { workspaceKey: "ssh:b", taskId: "same-task" }]);
    await act(async () => { root.render(<Probe identity="ssh:b" endpoint="two" enabled={false} />); });
    assert.equal(container.textContent, "unavailable");
    assert.equal(calls.length, 2);
  } finally { await act(async () => root.unmount()); }
});

test("failed outputs do not turn into empty success, and subagent query retains full route", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let request: unknown;
  let latest: TaskContextQueries | null = null;
  const outputService = { async listTaskOutputs() { throw new Error("Synthetic unavailable owner"); } };
  const agentService = { async listSessionSubagents(value: unknown) {
    request = value;
    return { revision: 1, childSessionIds: [], running: [], ended: { total: 0, items: [] } };
  } };
  function Probe() {
    latest = useTaskContextQueries({ scope: { workspacePath: "/project", workspaceIdentity: "ssh:target", remoteSessionId: "remote", sessionId: "task" }, enabled: true, outputService, agentService, refreshKey: "one" });
    return null;
  }
  try {
    await act(async () => { root.render(<Probe />); });
    assert.equal(latest!.outputs.status, "error");
    assert.equal(latest!.workers.status, "ready");
    assert.deepEqual(request, { workspacePath: "/project", workspaceIdentity: "ssh:target", remoteSessionId: "remote", sessionId: "task", endedLimit: 20 });
  } finally { await act(async () => root.unmount()); }
});
