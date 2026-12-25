import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  RUNNING_FILE_EDIT_REFRESH_MS,
  isAnyLocalTaskRunning,
  recentFileEditsRefreshMs,
  sameFileEdits,
  useRecentAgentFileEdits,
} from "../src/hooks/useRecentAgentFileEdits.js";
import { DEFAULT_REFRESH_MS } from "../src/hooks/useBackgroundActivity.js";
import { useRemoteWorkspaceSessionStore } from "../src/store/remoteWorkspaceSessionStore.js";

let visibility: DocumentVisibilityState = "visible";
Object.defineProperty(document, "visibilityState", {
  configurable: true,
  get: () => visibility,
});

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

function installLedger() {
  const calls: number[] = [];
  const listActivity = async () => {
    calls.push(Date.now());
    return {
      entries: [
        { kind: "file", taskId: "task-a", subject: "src/a.ts" },
        { kind: "file", taskId: "task-a", subject: "src/a.ts" },
        { kind: "file", taskId: "task-b", subject: "src/b.ts" },
      ],
    };
  };
  useRemoteWorkspaceSessionStore.setState({
    baseServices: { activityLedgerService: { listActivity } } as never,
  });
  return calls;
}

async function flush() {
  await act(async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  });
}

test("recentFileEditsRefreshMs: 10 s while running, background interval otherwise, none when hidden or paused", () => {
  const base = { visible: true, paused: false, backgroundRefreshMs: 60_000, anyTaskRunning: false };
  assert.equal(recentFileEditsRefreshMs(base), 60_000);
  assert.equal(
    recentFileEditsRefreshMs({ ...base, anyTaskRunning: true }),
    RUNNING_FILE_EDIT_REFRESH_MS,
  );
  assert.equal(recentFileEditsRefreshMs({ ...base, visible: false, anyTaskRunning: true }), null);
  assert.equal(recentFileEditsRefreshMs({ ...base, paused: true, anyTaskRunning: true }), null);
  assert.equal(recentFileEditsRefreshMs({ ...base, backgroundRefreshMs: null }), null);
});

test("isAnyLocalTaskRunning counts only local running or prewarming sessions", () => {
  const session = (phase: string) => ({ phase }) as never;
  assert.equal(isAnyLocalTaskRunning([{ sessions: [session("idle")] }]), false);
  assert.equal(isAnyLocalTaskRunning([{ sessions: [session("running")] }]), true);
  assert.equal(isAnyLocalTaskRunning([{ sessions: [session("prewarming")] }]), true);
  assert.equal(
    isAnyLocalTaskRunning([{ endpointKey: "remote-1", sessions: [session("running")] }]),
    false,
  );
});

test("sameFileEdits compares tasks and ordered paths", () => {
  assert.equal(sameFileEdits({ a: ["x"] }, { a: ["x"] }), true);
  assert.equal(sameFileEdits({ a: ["x"] }, { a: ["x", "y"] }), false);
  assert.equal(sameFileEdits({ a: ["x"] }, { b: ["x"] }), false);
  assert.equal(sameFileEdits({}, { a: [] }), false);
});

test("two identical ledger results keep the returned object identity", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  const calls = installLedger();
  const seen: object[] = [];
  function Probe() {
    seen.push(useRecentAgentFileEdits(true));
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Probe />));
    await flush();
    assert.equal(calls.length, 1);
    const first = seen.at(-1);
    assert.deepEqual(first, { "task-a": ["src/a.ts"], "task-b": ["src/b.ts"] });
    const rendersAfterFirst = seen.length;

    await act(async () => mock.timers.tick(DEFAULT_REFRESH_MS));
    await flush();
    assert.equal(calls.length, 2);
    assert.equal(seen.at(-1), first);
    // React may call the component once more before it bails out of an identical state update;
    // what matters is that nothing downstream sees a new object.
    assert.ok(seen.length <= rendersAfterFirst + 1, "an unchanged result causes no render cascade");
    assert.ok(seen.slice(rendersAfterFirst - 1).every((value) => value === first));
  } finally {
    await act(async () => root.unmount());
    container.remove();
    mock.timers.reset();
    useRemoteWorkspaceSessionStore.setState({ baseServices: null });
  }
});

test("no ledger read fires while the document is hidden; one fires when it becomes visible", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  const calls = installLedger();
  visibility = "hidden";
  function Probe() {
    useRecentAgentFileEdits(true);
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Probe />));
    await flush();
    await act(async () => mock.timers.tick(DEFAULT_REFRESH_MS * 3));
    await flush();
    assert.equal(calls.length, 0);

    await act(async () => setVisibility("visible"));
    await flush();
    assert.equal(calls.length, 1);

    await act(async () => setVisibility("hidden"));
    await act(async () => mock.timers.tick(DEFAULT_REFRESH_MS * 3));
    await flush();
    assert.equal(calls.length, 1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    mock.timers.reset();
    visibility = "visible";
    useRemoteWorkspaceSessionStore.setState({ baseServices: null });
  }
});
