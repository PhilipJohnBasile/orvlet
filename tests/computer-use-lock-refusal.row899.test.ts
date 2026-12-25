// Row 899 (revised): computer-use lock refusal driven by an injectable screen-lock state
// (specs/locked-screen-computer-use.md). Production feeds the state from Electron powerMonitor
// lock-screen/unlock-screen in computerUseMain.ts; here the lock is injected, so nobody locks a
// real login session. While locked no helper action request is dispatched and the live preview
// stops; unlocking never resumes a cancelled action — only a fresh request starts new work.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createComputerUseController, type ComputerUseExecuteRequest } from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import {
  ComputerUseHelperError,
  type ComputerUseHelperClient,
} from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import type { ComputerUsePreviewState } from "@orvlet/shared";

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function setup(overrides: { initialScreenLocked?: boolean; isScreenLocked?: () => boolean } = {}) {
  const calls: string[] = [];
  const terminated: Array<string | undefined> = [];
  const previewStates: ComputerUsePreviewState[] = [];
  let created = 0;
  let pendingAction: ReturnType<typeof deferred<unknown>> | null = null;
  let holdActions = false;

  const helper: ComputerUseHelperClient = {
    request: async (method) => {
      calls.push(method);
      if (method === "permissions") return { accessibility: true, screenRecording: true };
      if (method === "resolveApp") return { name: "TextEdit", pid: 100, running: true };
      // Row 1885: foreground input hides the other apps first; answered at once, never held.
      if (method === "hideOtherApps") return { hiddenPids: [] };
      if (method === "unhideApps") return { unhiddenPids: [] };
      if (holdActions) {
        pendingAction = deferred<unknown>();
        return pendingAction.promise;
      }
      return { done: method };
    },
    // Like the real client: pending requests fail with the terminate code, later requests start fresh.
    terminate: async (code, message) => {
      terminated.push(code);
      pendingAction?.reject(new ComputerUseHelperError(code ?? "terminated", message ?? "terminated"));
      pendingAction = null;
    },
    closeIdle: async () => "closed",
    isRunning: () => true,
  };

  const controller = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake",
    createHelper: () => { created += 1; return helper; },
    createPreviewHelper: () => helper,
    hostProcessIds: [4242],
    hostBundleIds: [],
    indicator: { show() {}, hide() {} },
    onStatusChanged() {},
    onPreviewState: (state) => previewStates.push(state),
    logger: { info() {}, warn() {} },
    idleHideMs: 60_000,
    previewIntervalMs: 1_000_000,
    previewHelperIdleMs: 1_000_000,
    ...overrides,
  });
  const request = (command: ComputerUseExecuteRequest["command"]): ComputerUseExecuteRequest => ({
    hostKey: "h", sessionId: "s", turnId: "t1", ownerWindowId: 7, workspaceKey: "/owned",
    requestId: `r-${Math.random()}`, command, interrupt: () => {},
  });
  const actionCalls = () => calls.filter((m) => m !== "permissions" && m !== "hideOtherApps" && m !== "unhideApps");
  return {
    controller, request, calls, actionCalls, terminated, previewStates,
    get created() { return created; },
    holdActions() { holdActions = true; },
    releaseActions() { holdActions = false; },
  };
}

test("locked from the start: actions are refused and no helper is created or dispatched to", async () => {
  const f = setup({ initialScreenLocked: true });
  try {
    assert.equal(f.controller.isScreenLocked(), true);
    const click = await f.controller.execute(f.request({ method: "click", app: "TextEdit", x: 1, y: 1 }));
    assert.equal(!click.ok && click.error.code, "screen_locked");
    const list = await f.controller.execute(f.request({ method: "listApps" }));
    assert.equal(!list.ok && list.error.code, "screen_locked");
    assert.equal(f.created, 0);
    assert.deepEqual(f.calls, []);
    // A cancellation is not an action: it still goes through while locked.
    const cancel = await f.controller.execute(f.request({ method: "cancelRequest", requestId: "nope" }));
    assert.equal(cancel.ok, true);
  } finally { await f.controller.dispose(); }
});

test("injected lock state is consulted per request; a fresh request after unlock runs", async () => {
  let locked = true;
  const f = setup({ isScreenLocked: () => locked });
  try {
    const refused = await f.controller.execute(f.request({ method: "typeText", app: "TextEdit", text: "hi" }));
    assert.equal(!refused.ok && refused.error.code, "screen_locked");
    assert.deepEqual(f.actionCalls(), []);
    locked = false;
    await flush();
    // Unlocking alone dispatched nothing.
    assert.deepEqual(f.actionCalls(), []);
    const fresh = await f.controller.execute(f.request({ method: "typeText", app: "TextEdit", text: "hi" }));
    assert.equal(fresh.ok, true);
    assert.deepEqual(f.actionCalls(), ["resolveApp", "typeText"]);
  } finally { await f.controller.dispose(); }
});

test("locking mid-action cancels it, stops the preview, and unlock never resumes it", async () => {
  const f = setup();
  try {
    f.controller.setPreviewWanted(7, true);
    f.holdActions();
    const pending = f.controller.execute(f.request({ method: "typeText", app: "TextEdit", text: "slow" }));
    await flush();
    assert.deepEqual(f.actionCalls(), ["resolveApp", "typeText"]);
    assert.ok(f.previewStates.some((s) => s.status === "live"), "preview went live for the acting request");

    f.controller.setScreenLocked(true);
    const result = await pending;
    assert.equal(!result.ok && result.error.code, "screen_locked");
    assert.ok(f.terminated.includes("screen_locked"));
    assert.equal(f.controller.isScreenLocked(), true);
    // The preview stopped: the owning window's state is idle again.
    assert.equal(f.previewStates.at(-1)?.status, "idle");
    assert.equal(f.controller.getPreviewStateForWindow(7).status, "idle");

    // New work while locked is refused without any dispatch.
    const callsAtLock = [...f.calls];
    const refused = await f.controller.execute(f.request({ method: "click", app: "TextEdit", x: 1, y: 1 }));
    assert.equal(!refused.ok && refused.error.code, "screen_locked");
    assert.deepEqual(f.calls, callsAtLock);

    // Unlock resumes nothing: no re-dispatch of the cancelled typeText, no new helper traffic.
    f.releaseActions();
    f.controller.setScreenLocked(false);
    await flush();
    assert.deepEqual(f.calls, callsAtLock);
    assert.equal(f.controller.isScreenLocked(), false);

    // Only a fresh request starts new work.
    const fresh = await f.controller.execute(f.request({ method: "click", app: "TextEdit", x: 1, y: 1 }));
    assert.equal(fresh.ok, true);
    assert.deepEqual(f.actionCalls().slice(-2), ["resolveApp", "click"]);
  } finally { await f.controller.dispose(); }
});
