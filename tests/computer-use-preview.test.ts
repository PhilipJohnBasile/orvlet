// Run with: pnpm exec tsx --test tests/computer-use-preview.test.ts
// specs/computer-use.md, "Live preview" and "One capture process": frames from the agent's own
// screenshots, refresh frames from the same capture helper (never a second capturing process) while
// acting and wanted, the permission preflight without a prompt, and stop/dispose ending the refresh.
// Uses a fake helper (a Node child process).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import {
  computerUsePreviewFrameSchema,
  extractComputerUseScreenshot,
  type ComputerUsePreviewFrame,
  type ComputerUsePreviewState,
} from "../packages/shared/src/index.ts";
import { createComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import {
  createComputerUseController,
  type ComputerUseExecuteRequest,
} from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import { computerUsePreviewMessage } from "../packages/ui/src/computer-use/computerUsePreviewModel.ts";

// A 1x1 JPEG-typed payload is enough: nothing decodes it here.
const IMAGE = Buffer.from("fake-jpeg-bytes").toString("base64");

// The fake helper logs every method it receives to stderr as `CALL <method>`, so tests can prove
// that `requestPermission` is never called. FAKE_SCREEN=0 reports no Screen Recording permission;
// FAKE_SCREENSHOT_DELAY_MS delays screenshots; FAKE_FAIL_SECOND_SCREENSHOT=1 fails the second screenshot.
const FAKE_HELPER = `
const readline = require("node:readline");
let screenshotCalls = 0;
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 6, helperVersion: "test", osVersion: "0" }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  process.stderr.write("CALL " + request.method + "\\n");
  const reply = (body) => process.stdout.write(JSON.stringify({ type: "response", id: request.id, ...body }) + "\\n");
  if (request.method === "resolveApp") return reply({ ok: true, result: { name: request.params.app, bundleId: "com.example." + request.params.app, pid: 321, running: true } });
  if (request.method === "permissions") return reply({ ok: true, result: { accessibility: true, screenRecording: process.env.FAKE_SCREEN !== "0" } });
  if (request.method === "requestPermission") return reply({ ok: true, result: { granted: true } });
  if (request.method === "screenshot") {
    if (process.env.FAKE_FAIL_SECOND_SCREENSHOT === "1" && screenshotCalls++ === 1) {
      return reply({ ok: false, error: { code: "capture_failed", message: "Test refresh failure." } });
    }
    const answer = () => reply({ ok: true, result: { app: { name: "X" }, windowTitle: "Doc " + request.params.app + " " + request.params.maxImageEdge + (request.params.observeOnly === true ? " observe-only" : ""), coordinateSpace: "px", screenshot: { mimeType: "image/jpeg", data: "${IMAGE}", width: 800, height: 600 } } });
    const delay = Number(process.env.FAKE_SCREENSHOT_DELAY_MS ?? "0");
    return delay > 0 ? setTimeout(answer, delay) : answer();
  }
  if (request.method === "frontmostWindow") return reply({ ok: true, result: { app: { name: "TextEdit", bundleId: "com.apple.TextEdit", pid: 321 }, window: { windowId: 5, title: "Doc" } } });
  if (request.method === "getAppState") return reply({ ok: true, result: { snapshotId: 1, elements: [], windowTitle: "State", screenshot: { mimeType: "image/jpeg", data: "${IMAGE}", width: 640, height: 480 } } });
  reply({ ok: true, result: { performed: true } });
});
`;

interface FakeHelperLog {
  diagnostics?: string[];
  calls: string[];
  spawned: number;
}

function fakeHelperFactory(log: FakeHelperLog, env: Record<string, string> = {}) {
  return () => {
    log.spawned += 1;
    return createComputerUseHelperClient({
      executablePath: process.execPath,
      logger: {
        info: (message) => { if (message.includes("helper-correlation")) (log.diagnostics ??= []).push(message); },
        warn: (message) => {
          for (const line of message.split("\n")) {
            const match = /CALL (\w+)/u.exec(line);
            if (match?.[1]) log.calls.push(match[1]);
          }
        },
      },
      startTimeoutMs: 5_000,
      forceKillDelayMs: 500,
      spawnProcess: () =>
        spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } }),
    });
  };
}

function request(command: ComputerUseExecuteRequest["command"]): ComputerUseExecuteRequest {
  return {
    hostKey: "h",
    ownerWindowId: 7,
    workspaceKey: "/work/project-a",
    sessionId: "s",
    turnId: "t1",
    requestId: `r-${Math.random()}`,
    command,
    interrupt: () => {},
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await wait(20);
  }
}

/** Helper methods that capture with ScreenCaptureKit. */
const CAPTURE_METHODS = new Set(["screenshot", "getAppState", "findText", "zoom"]);

function setup(options: { agentEnv?: Record<string, string>; idleHideMs?: number } = {}) {
  const agentLog: FakeHelperLog = { calls: [], spawned: 0 };
  const previewLog: FakeHelperLog = { calls: [], spawned: 0 };
  const frames: ComputerUsePreviewFrame[] = [];
  const states: ComputerUsePreviewState[] = [];
  const routedStates: Array<{ state: ComputerUsePreviewState; ownerWindowId: number }> = [];
  const controller = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake",
    createHelper: fakeHelperFactory(agentLog, options.agentEnv),
    createPreviewHelper: fakeHelperFactory(previewLog),
    hostProcessIds: [4242],
    hostBundleIds: [],
    indicator: { show: () => {}, hide: () => {} },
    onStatusChanged: () => {},
    onPreviewFrame: (frame) => frames.push(frame),
    onPreviewState: (state, ownerWindowId) => {
      states.push(state);
      routedStates.push({ state, ownerWindowId });
    },
    logger: { info: () => {}, warn: () => {} },
    idleHideMs: options.idleHideMs ?? 400,
    previewIntervalMs: 60,
    previewHelperIdleMs: 200,
  });
  return { controller, frames, states, routedStates, agentLog, previewLog };
}

test("extractComputerUseScreenshot accepts only well-formed JPEG/PNG payloads", () => {
  assert.deepEqual(
    extractComputerUseScreenshot({ windowTitle: "W", screenshot: { mimeType: "image/jpeg", data: "AA==", width: 2, height: 3 } }),
    { mimeType: "image/jpeg", data: "AA==", width: 2, height: 3, windowTitle: "W" },
  );
  assert.equal(extractComputerUseScreenshot({ screenshot: { mimeType: "image/svg+xml", data: "AA==", width: 2, height: 3 } }), null);
  assert.equal(extractComputerUseScreenshot({ screenshot: { mimeType: "image/png", data: "", width: 2, height: 3 } }), null);
  assert.equal(extractComputerUseScreenshot({ screenshot: { mimeType: "image/png", data: "AA==", width: 0, height: 3 } }), null);
  assert.equal(extractComputerUseScreenshot(null), null);
});

test("the agent's own screenshots become frames without any extra capture", async () => {
  const { controller, frames, previewLog } = setup();
  const result = await controller.execute(request({ method: "getAppState", app: "TextEdit", screenshot: true }));
  assert.equal(result.ok, true);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.source, "agent");
  assert.equal(frames[0]!.app, "TextEdit");
  assert.equal(frames[0]!.sessionId, "s");
  assert.equal(frames[0]!.workspaceKey, "/work/project-a");
  assert.equal(frames[0]!.width, 640);
  assert.ok(computerUsePreviewFrameSchema.safeParse(frames[0]).success);
  // Nobody wants the preview panel, so the preview helper never started.
  assert.equal(previewLog.spawned, 0);
  await controller.dispose();
});

test("preview admission and initial state are restricted to the owning window", async () => {
  const { controller, frames, previewLog } = setup({ idleHideMs: 2_000 });
  try {
    assert.deepEqual(controller.getPreviewStateForWindow(12), {
      status: "idle",
      app: null,
      sessionId: null,
      workspaceKey: null,
    });
    controller.setPreviewWanted(12, true);
    const action = await controller.execute(request({ method: "click", app: "TextEdit", x: 1, y: 1 }));
    assert.equal(action.ok, true);
    await wait(150);
    assert.equal(previewLog.spawned, 0, "another window's panel must not request this task's screen");

    controller.setPreviewWanted(7, true);
    await waitFor(() => frames.some((frame) => frame.source === "preview"));
    assert.equal(controller.getPreviewStateForWindow(7).sessionId, "s");
    assert.equal(controller.getPreviewStateForWindow(12).sessionId, null);
  } finally {
    await controller.dispose();
  }
});

test("a new task clears the prior owner's preview scope", async () => {
  const { controller, frames, routedStates } = setup({ idleHideMs: 2_000 });
  try {
    controller.setPreviewWanted(7, true);
    await controller.execute(request({ method: "click", app: "TextEdit", x: 1, y: 1 }));
    await waitFor(() => frames.some((frame) => frame.source === "preview"));

    await controller.execute({
      ...request({ method: "click", app: "Notes", x: 1, y: 1 }),
      ownerWindowId: 12,
      workspaceKey: "/work/project-b",
      sessionId: "s2",
    });

    assert.ok(
      routedStates.some(({ ownerWindowId, state }) =>
        ownerWindowId === 7 && state.status === "idle" && state.app === null &&
        state.sessionId === null && state.workspaceKey === null),
      "the previous window must receive an unscoped clear instead of retaining its old task image",
    );
    assert.equal(controller.getPreviewStateForWindow(7).sessionId, null);
    assert.equal(controller.getPreviewStateForWindow(12).sessionId, "s2");
  } finally {
    await controller.dispose();
  }
});

test("refresh frames come from the capture helper only while acting and wanted, and stop afterwards", async () => {
  const { controller, frames, states, agentLog, previewLog } = setup({ idleHideMs: 500 });
  try {
    controller.setPreviewWanted(7, true);
    // Wanted but idle: nothing is captured.
    await wait(150);
    assert.equal(agentLog.spawned, 0);
    await controller.execute(request({ method: "click", app: "TextEdit", x: 1, y: 1 }));
    await waitFor(() => frames.some((frame) => frame.source === "preview"));
    const preview = frames.find((frame) => frame.source === "preview")!;
    // The resolved process is targeted, never the loose name, at the preview size.
    assert.equal(preview.windowTitle, "Doc pid:321 800 observe-only", "a refresh leaves the agent's coordinate mapping alone");
    assert.deepEqual(states.at(-1), {
      status: "live",
      app: "TextEdit",
      sessionId: "s",
      workspaceKey: "/work/project-a",
    });
    // One capture process: the refresh ran in the agent's helper and no other helper was started.
    assert.equal(agentLog.spawned, 1);
    assert.ok(agentLog.calls.includes("screenshot"));
    assert.equal(previewLog.spawned, 0);
    assert.ok(!agentLog.calls.includes("requestPermission"));
    // After the indicator hides, refresh stops and the state goes idle.
    await waitFor(() => states.at(-1)?.status === "idle", 3_000);
    const count = frames.length;
    await wait(250);
    assert.equal(frames.length, count);
  } finally {
    await controller.dispose();
  }
});

test("a failed refresh marks the previous picture stale and recovers on the next valid refresh", async () => {
  const { controller, frames, states, previewLog, agentLog } = setup({
    agentEnv: { FAKE_FAIL_SECOND_SCREENSHOT: "1" },
    idleHideMs: 2_000,
  });
  try {
    controller.setPreviewWanted(7, true);
    const action = await controller.execute(request({ method: "click", app: "TextEdit", x: 1, y: 1 }));
    assert.equal(action.ok, true);
    await waitFor(() => frames.some((frame) => frame.source === "preview"));
    await waitFor(() => states.some((state) => state.status === "unavailable"));
    controller.setPreviewWanted(7, false);
    assert.equal(frames.filter((frame) => frame.source === "preview").length, 1);
    assert.match(computerUsePreviewMessage({ status: "unavailable", app: "TextEdit" }) ?? "", /out of date/u);
    const unavailableIndex = states.findIndex((state) => state.status === "unavailable");
    controller.setPreviewWanted(7, true);
    await waitFor(() => frames.filter((frame) => frame.source === "preview").length > 1);
    const recoveredIndex = states.findIndex((state, index) => index > unavailableIndex && state.status === "live");
    assert.ok(unavailableIndex >= 0 && recoveredIndex > unavailableIndex);
    assert.deepEqual(states[recoveredIndex], {
      status: "live",
      app: "TextEdit",
      sessionId: "s",
      workspaceKey: "/work/project-a",
    });
    // A failed refresh is answered by the helper; it never ends the shared capture helper.
    assert.equal(agentLog.spawned, 1);
    assert.equal(previewLog.spawned, 0);
  } finally {
    await controller.dispose();
  }
});

test("without Screen Recording the preview reports it and never asks for the permission", async () => {
  const { controller, frames, states, previewLog, agentLog } = setup({ agentEnv: { FAKE_SCREEN: "0" } });
  try {
    controller.setPreviewWanted(7, true);
    await controller.execute(request({ method: "click", app: "Notes", x: 1, y: 1 }));
    await waitFor(() => states.some((state) => state.status === "permission-missing"));
    assert.deepEqual(states.find((state) => state.status === "permission-missing"), {
      status: "permission-missing",
      app: "Notes",
      sessionId: "s",
      workspaceKey: "/work/project-a",
    });
    await wait(200);
    assert.equal(frames.filter((frame) => frame.source === "preview").length, 0);
    assert.ok(agentLog.calls.includes("permissions"));
    assert.ok(!agentLog.calls.includes("screenshot"));
    assert.ok(!agentLog.calls.includes("requestPermission"));
    assert.equal(previewLog.spawned, 0);
    assert.match(computerUsePreviewMessage({ status: "permission-missing", app: "Notes" }) ?? "", /Screen Recording/u);
  } finally {
    await controller.dispose();
  }
});

test("a slow refresh delays the next agent action only until the capture helper answers it", async () => {
  const { controller, agentLog } = setup({ agentEnv: { FAKE_SCREENSHOT_DELAY_MS: "400" }, idleHideMs: 2_000 });
  try {
    controller.setPreviewWanted(7, true);
    await controller.execute(request({ method: "click", app: "TextEdit", x: 1, y: 1 }));
    await waitFor(() => agentLog.calls.includes("screenshot"));
    const started = Date.now();
    const typed = await controller.execute(request({ method: "typeText", app: "TextEdit", text: "hi" }));
    assert.equal(typed.ok, true);
    assert.ok(Date.now() - started < 2_000, "the agent action waited longer than the refresh");
    assert.equal(agentLog.spawned, 1, "the refresh did not end the capture helper");
  } finally {
    await controller.dispose();
  }
});

test("stop ends the refresh and the preview helper; not wanted means no capture", async () => {
  const { controller, frames, states } = setup({ idleHideMs: 5_000 });
  controller.setPreviewWanted(7, true);
  await controller.execute(request({ method: "click", app: "TextEdit", x: 1, y: 1 }));
  await waitFor(() => frames.some((frame) => frame.source === "preview"));
  await controller.stop();
  assert.deepEqual(states.at(-1), {
    status: "idle",
    app: null,
    sessionId: "s",
    workspaceKey: "/work/project-a",
  });
  const count = frames.length;
  await wait(250);
  assert.equal(frames.length, count);
  // The next turn acts again; with the panel collapsed nothing is captured.
  controller.setPreviewWanted(7, false);
  const next = await controller.execute({ ...request({ method: "click", app: "TextEdit", x: 1, y: 1 }), turnId: "t2" });
  assert.equal(next.ok, true);
  await wait(250);
  assert.equal(frames.length, count);
  await controller.dispose();
});


test("one capture process: agent captures, refresh frames and Appshots never run in a second helper", async () => {
  const { controller, frames, previewLog, agentLog } = setup({ idleHideMs: 2_000 });
  try {
    controller.setPreviewWanted(7, true);
    await controller.execute(request({ method: "click", app: "TextEdit", x: 1, y: 1 }));
    await waitFor(() => frames.some((frame) => frame.source === "preview"));
    for (const command of [
      { method: "findText", app: "TextEdit", query: "total" },
      { method: "screenshot", app: "TextEdit" },
      { method: "getAppState", app: "TextEdit", screenshot: true },
    ] as const) {
      const reply = await controller.execute(request(command as ComputerUseExecuteRequest["command"]));
      assert.equal(reply.ok, true, `${command.method}: ${JSON.stringify(reply)}`);
    }
    const shot = await controller.captureFrontmostWindow();
    assert.equal(shot.ok, true, JSON.stringify(shot));
    await waitFor(() => frames.filter((frame) => frame.source === "preview").length > 1);
    assert.equal(agentLog.spawned, 1);
    for (const method of ["findText", "screenshot", "getAppState", "frontmostWindow"]) {
      assert.ok(agentLog.calls.includes(method), `${method} ran in the capture helper`);
    }
    assert.deepEqual(previewLog.calls.filter((method) => CAPTURE_METHODS.has(method)), []);
    assert.equal(previewLog.spawned, 0);
    assert.ok(agentLog.diagnostics?.some((line) => line.includes("role=agent") && line.includes("event=dispatch")));
  } finally { await controller.dispose(); }
});

test("hiding the owned preview before first activity avoids a preview helper without suppressing agent images", async () => {
  const { controller, previewLog, frames } = setup({ idleHideMs: 2_000 });
  try {
    controller.setPreviewWanted(7, true);
    controller.setPreviewWanted(7, false);
    const reply = await controller.execute(request({ method: "getAppState", app: "TextEdit" }));
    assert.equal(reply.ok, true);
    await wait(150);
    assert.equal(previewLog.spawned, 0);
    assert.equal(frames.filter((frame) => frame.source === "agent").length, 1);
  } finally { await controller.dispose(); }
});
