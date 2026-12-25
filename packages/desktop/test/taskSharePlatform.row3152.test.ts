// Actual production renderer factory wiring for the row 3152 preload capabilities.
import assert from "node:assert/strict";
import test from "node:test";
import type { IPlatformService, TaskShareReadRequest, TaskShareState } from "@orvlet/shared";

const keys = ["getTaskShareState", "createTaskShare", "revokeTaskShare", "onTaskShareStateChanged", "onTaskShareReadRequest", "reportTaskShareReadResult"] as const;

test("production desktop platform forwards sharing calls, events, replies and disposal", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); });
  const calls: unknown[][] = [];
  const state: TaskShareState = { shares: [] };
  const stateHandlers = new Set<(next: TaskShareState) => void>();
  const readHandlers = new Set<(request: TaskShareReadRequest) => void>();
  const bridge = {
    getTaskShareState: async () => { calls.push(["get"]); return state; },
    createTaskShare: async (input: unknown) => { calls.push(["create", input]); return state; },
    revokeTaskShare: async (id: string) => { calls.push(["revoke", id]); return state; },
    onTaskShareStateChanged: (handler: (next: TaskShareState) => void) => { stateHandlers.add(handler); return () => { stateHandlers.delete(handler); }; },
    onTaskShareReadRequest: (handler: (request: TaskShareReadRequest) => void) => { readHandlers.add(handler); return () => { readHandlers.delete(handler); }; },
    reportTaskShareReadResult: (result: unknown) => { calls.push(["report", result]); },
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { orvlet: bridge } });
  const { createDesktopPlatform } = await import("../src/renderer/src/desktopPlatform.js");
  const { withDesktopSupportBundle } = await import("../src/renderer/src/desktopSupportBundlePlatform.js");
  const platform: IPlatformService = withDesktopSupportBundle(createDesktopPlatform({ isLocalDevelopmentRuntime: true }));
  for (const key of keys) assert.equal(typeof platform[key], "function", key);
  const input = { workspace: "/fixture", taskId: "task", title: "Task", remote: false };
  assert.equal(await platform.getTaskShareState!(), state);
  assert.equal(await platform.createTaskShare!(input), state);
  assert.equal(await platform.revokeTaskShare!("share"), state);
  const states: TaskShareState[] = [];
  const requests: TaskShareReadRequest[] = [];
  const unsubscribeState = platform.onTaskShareStateChanged!((next) => states.push(next));
  const unsubscribeRead = platform.onTaskShareReadRequest!((request) => requests.push(request));
  const request: TaskShareReadRequest = { kind: "snapshot", scope: input, shareId: "share", requestId: "request" };
  for (const handler of stateHandlers) handler(state);
  for (const handler of readHandlers) handler(request);
  assert.deepEqual(states, [state]); assert.deepEqual(requests, [request]);
  const result = { requestId: "request", outcome: "unavailable" as const };
  platform.reportTaskShareReadResult!(result);
  assert.deepEqual(calls, [["get"], ["create", input], ["revoke", "share"], ["report", result]]);
  unsubscribeState(); unsubscribeRead();
  assert.equal(stateHandlers.size, 0); assert.equal(readHandlers.size, 0);
  Object.defineProperty(globalThis, "window", { configurable: true, value: { orvlet: {} } });
  const older = withDesktopSupportBundle(createDesktopPlatform({ isLocalDevelopmentRuntime: false }));
  for (const key of keys) assert.equal(older[key], undefined, `absent preload capability stays absent: ${key}`);
});
