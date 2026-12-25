import assert from "node:assert/strict";
import { test } from "node:test";
import { createComputerUseLivePreview } from "../packages/desktop/src/main/computerUse/computerUseLivePreview.ts";
import { createComputerUseController } from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import type { ComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const actor = () => ({ hostKey: "h", sessionId: "s", turnId: "t", ownerWindowId: 7,
  workspaceKey: "/owned", appName: "Owned fixture", target: "pid:123", interrupt() {} });
const image = { screenshot: { mimeType: "image/jpeg", data: "AA==", width: 2, height: 3 } };

function setup(screenshot?: Promise<unknown>) {
  let active: ReturnType<typeof actor> | null = actor();
  let busy = false;
  const permissions = deferred<unknown>();
  const calls: string[] = [];
  const frames: unknown[] = [];
  let created = 0;
  const helper: ComputerUseHelperClient = {
    request: async (method) => { calls.push(method); return method === "permissions" ? permissions.promise : screenshot ?? image; },
    terminate: async () => { calls.push("terminate"); }, closeIdle: async () => "closed", isRunning: () => true,
  };
  const preview = createComputerUseLivePreview({
    getActive: () => active, isAgentRequestInFlight: () => busy, isSupported: () => true,
    // The capture helper is the agent's (one capture process); counting its lookups proves that a
    // skipped refresh never reaches it.
    helperPath: "/owned", captureHelper: () => { created++; return helper; }, createHelper: () => helper,
    previewIntervalMs: 1_000_000, previewHelperIdleMs: 1_000_000,
    onPreviewFrame: (frame) => frames.push(frame),
  });
  return { preview, permissions, calls, frames, get created() { return created; },
    setBusy(value: boolean) { busy = value; }, setActive(value: ReturnType<typeof actor> | null) { active = value; } };
}

test("active agent skips a new preview before helper creation or permission access", async () => {
  const f = setup();
  try { f.setBusy(true); f.preview.setWanted(7, true); await flush(); assert.equal(f.created, 0); assert.deepEqual(f.calls, []); }
  finally { f.preview.dispose(); }
});

test("agent admission during permission preflight prevents screenshot dispatch", async () => {
  const f = setup();
  try {
    f.preview.setWanted(7, true); assert.deepEqual(f.calls, ["permissions"]);
    f.setBusy(true); f.permissions.resolve({ screenRecording: true }); await flush();
    assert.deepEqual(f.calls, ["permissions"]); assert.equal(f.frames.length, 0);
  } finally { f.preview.dispose(); }
});

for (const change of ["hide", "replace-actor", "end-helper", "dispose"] as const) {
  test(`${change} during permission preflight cannot send a stale screenshot`, async () => {
    const f = setup();
    try {
      f.preview.setWanted(7, true);
      if (change === "hide") f.preview.setWanted(7, false);
      if (change === "replace-actor") f.setActive(actor());
      if (change === "end-helper") f.preview.endHelper();
      if (change === "dispose") f.preview.dispose();
      f.permissions.resolve({ screenRecording: true }); await flush();
      assert.equal(f.calls.filter((method) => method === "screenshot").length, 0);
      assert.equal(f.frames.length, 0);
    } finally { f.preview.dispose(); }
  });
}

test("unchanged actor and demand still produce a permission-checked image", async () => {
  const f = setup();
  try {
    f.preview.setWanted(7, true); f.permissions.resolve({ screenRecording: true }); await flush();
    assert.deepEqual(f.calls, ["permissions", "screenshot"]); assert.equal(f.frames.length, 1);
  } finally { f.preview.dispose(); }
});

test("Screen Recording denial remains nonprompting and performs no screenshot", async () => {
  const f = setup();
  try {
    f.preview.setWanted(7, true); f.permissions.resolve({ screenRecording: false }); await flush();
    assert.deepEqual(f.calls, ["permissions"]); assert.equal(f.frames.length, 0);
  } finally { f.preview.dispose(); }
});

test("refresh remains available when the agent completes, without changing helper deadline", async () => {
  const f = setup();
  try {
    f.setBusy(true); f.preview.setWanted(7, true); await flush(); assert.equal(f.created, 0);
    f.preview.setWanted(7, false); f.setBusy(false); f.preview.setWanted(7, true);
    f.permissions.resolve({ screenRecording: true }); await flush();
    assert.deepEqual(f.calls, ["permissions", "screenshot"]); assert.equal(f.frames.length, 1);
  } finally { f.preview.dispose(); }
});

test("an existing preview capture continues without delaying agent admission or dispatching another capture", async () => {
  const capture = deferred<unknown>();
  const f = setup(capture.promise);
  try {
    f.preview.setWanted(7, true); f.permissions.resolve({ screenRecording: true }); await flush();
    assert.deepEqual(f.calls, ["permissions", "screenshot"]); assert.equal(f.frames.length, 0);
    f.setBusy(true);
    f.preview.setWanted(7, false); f.preview.setWanted(7, true); await flush();
    assert.deepEqual(f.calls, ["permissions", "screenshot"]);
    assert.equal(f.calls.includes("terminate"), false);
    capture.resolve(image); await flush();
    assert.equal(f.frames.length, 1);
    f.preview.setWanted(7, false); f.preview.setWanted(7, true); await flush();
    assert.deepEqual(f.calls, ["permissions", "screenshot"]);
  } finally { f.preview.dispose(); }
});

test("controller records agent admission before preview activation for a stalled zoom", async () => {
  const pendingZoom = deferred<unknown>();
  const previewCalls: string[] = [];
  const agentCalls: Array<{ method: string; timeoutMs?: number }> = [];
  let previewCreated = 0;
  const agent: ComputerUseHelperClient = {
    request: async (method, _params, options) => {
      agentCalls.push({ method, timeoutMs: options?.timeoutMs });
      if (method === "permissions") return { accessibility: true, screenRecording: true };
      if (method === "resolveApp") return { name: "Owned fixture", pid: 123, running: true };
      if (method === "zoom") return await pendingZoom.promise;
      return image;
    }, terminate: async () => {}, closeIdle: async () => "closed", isRunning: () => true,
  };
  const controller = createComputerUseController({
    platform: "darwin", darwinMajorVersion: 27, helperPath: "/owned", createHelper: () => agent,
    createPreviewHelper: () => {
      previewCreated++;
      return { ...agent, request: async (method) => { previewCalls.push(method); return method === "permissions" ? { screenRecording: true } : image; } };
    },
    hostProcessIds: [999], hostBundleIds: [], indicator: { show() {}, hide() {} },
    onStatusChanged() {}, logger: { info() {}, warn() {} }, previewIntervalMs: 1_000_000,
  });
  try {
    controller.setPreviewWanted(7, true);
    const result = controller.execute({ ...actor(), requestId: "zoom-owned", command: {
      method: "zoom", app: "Owned fixture", x: 10, y: 10, width: 220, height: 160,
    } });
    await flush();
    assert.equal(agentCalls.some((call) => call.method === "zoom" && call.timeoutMs === 15_000), true);
    assert.equal(previewCreated, 0); assert.deepEqual(previewCalls, []);
    pendingZoom.resolve(image); assert.equal((await result).ok, true);
  } finally { await controller.dispose(); }
});
