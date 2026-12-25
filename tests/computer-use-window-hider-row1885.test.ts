// Foreground computer use hides other apps and restores them (specs/computer-use.md, row 1885).
// Run: pnpm exec tsx --test tests/computer-use-window-hider-row1885.test.ts
// The native hide/unhide is smoke-tested against a real helper by
// tests/fixtures/computer-use-hide-others-smoke.row1885.mjs.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createForegroundWindowHider } from "../packages/desktop/src/main/computerUse/computerUseWindowHider.ts";
import type { ComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import {
  createComputerUseController,
  type ComputerUseExecuteRequest,
} from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";

const quiet = { info: () => undefined, warn: () => undefined };

test("the hider keeps Orvlet and every app used in the run visible and restores only what it hid", async () => {
  const calls: string[] = [];
  let unhide = true;
  const hider = createForegroundWindowHider({
    port: {
      hideOthers: async (keep) => { calls.push(`hide keep=${[...keep].sort((a, b) => a - b).join(",")}`); return [10, 11]; },
      unhide: async (pids) => { calls.push(`unhide ${pids.join(",")}`); return pids; },
    },
    hostPids: [1],
    unhideWhenFinished: () => unhide,
    logger: quiet,
  });
  await hider.begin(100);
  await hider.begin(100);
  assert.deepEqual(calls, ["hide keep=1,100"], "a second action on the same app hides nothing again");
  assert.deepEqual(hider.hiddenPids(), [10, 11]);
  await hider.begin(200);
  assert.equal(calls[1], "hide keep=1,100,200", "an app used earlier in the run stays visible");
  await hider.end("finished");
  assert.deepEqual(calls.slice(2), ["unhide 10,11"]);
  assert.deepEqual(hider.hiddenPids(), []);
  await hider.end("finished");
  assert.equal(calls.length, 3, "nothing is restored twice");

  // Unhide apps when finished: off leaves them hidden and forgets them.
  unhide = false;
  await hider.begin(100);
  await hider.end("finished");
  assert.equal(calls.at(-1)!.startsWith("unhide"), false);
  assert.deepEqual(hider.hiddenPids(), []);
  await hider.begin(undefined);
  await hider.begin(-3);
  assert.equal(calls.filter((call) => call.startsWith("hide")).length, 3, "no target means nothing is hidden");
});

test("a failing helper never blocks the action and a setting read error restores the windows", async () => {
  const unhidden: number[][] = [];
  let failHide = true;
  const hider = createForegroundWindowHider({
    port: {
      hideOthers: async () => { if (failHide) throw new Error("helper gone"); return [5]; },
      unhide: async (pids) => { unhidden.push([...pids]); return pids; },
    },
    hostPids: [1],
    unhideWhenFinished: () => { throw new Error("settings unreadable"); },
    logger: quiet,
  });
  await hider.begin(9);
  assert.deepEqual(hider.hiddenPids(), []);
  failHide = false;
  await hider.begin(9);
  assert.deepEqual(hider.hiddenPids(), [5]);
  await hider.end("quit");
  assert.deepEqual(unhidden, [[5]], "an unreadable setting restores the user's windows");
});

function fakeHelper(log: string[], hidden: number[]): ComputerUseHelperClient {
  return {
    request: async (method, params) => {
      log.push(method);
      if (method === "resolveApp") return { name: String(params.app), bundleId: `com.example.${String(params.app)}`, pid: 100, running: true };
      if (method === "hideOtherApps") { log.push(`keep:${(params.keepPids as number[]).join(",")}`); return { hiddenPids: hidden }; }
      if (method === "unhideApps") { log.push(`restore:${(params.pids as number[]).join(",")}`); return { unhiddenPids: params.pids }; }
      return { ok: true };
    },
    terminate: async () => undefined,
    closeIdle: async () => "closed",
    isRunning: () => true,
  };
}

function controllerWith(t: TestContext, log: string[], options: { unhide?: boolean; hidden?: number[] } = {}) {
  const instance = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake",
    createHelper: () => fakeHelper(log, options.hidden ?? [31, 32]),
    hostProcessIds: [4242],
    hostBundleIds: [],
    indicator: { show: () => undefined, hide: () => undefined },
    onStatusChanged: () => undefined,
    logger: quiet,
    idleHideMs: 30,
    unhideAppsWhenFinished: () => options.unhide ?? true,
  });
  t.after(() => instance.dispose());
  return instance;
}

const req = (command: ComputerUseExecuteRequest["command"]): ComputerUseExecuteRequest => ({
  hostKey: "h", sessionId: "s", turnId: "t1", requestId: `r-${Math.random()}`, command, interrupt: () => undefined,
});

test("foreground input hides the other apps before it runs; looking and background input do not", async (t) => {
  const log: string[] = [];
  const instance = controllerWith(t, log);
  await instance.execute(req({ method: "getAppState", app: "TextEdit" }));
  await instance.execute(req({ method: "screenshot", app: "TextEdit" }));
  assert.ok(!log.includes("hideOtherApps"), "observation leaves the other windows alone");
  await instance.execute(req({ method: "click", app: "TextEdit", elementIndex: 3, background: true }));
  assert.ok(!log.includes("hideOtherApps"), "an AX-only background action leaves the other windows alone");
  await instance.execute(req({ method: "click", app: "TextEdit", x: 5, y: 6 }));
  const hideAt = log.indexOf("hideOtherApps");
  assert.ok(hideAt >= 0, "foreground input hides the other apps");
  assert.equal(log[hideAt + 1], "keep:4242,100", "Orvlet and the target app stay visible");
  assert.ok(hideAt < log.lastIndexOf("click"), "the others are hidden before the click is sent");
});

test("the windows come back when the run goes idle, is stopped or Orvlet quits", async (t) => {
  const log: string[] = [];
  const instance = controllerWith(t, log);
  await instance.execute(req({ method: "typeText", app: "TextEdit", text: "hi" }));
  assert.ok(!log.includes("unhideApps"));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.ok(log.includes("restore:31,32"), "finished: the hidden apps are restored");

  const stopLog: string[] = [];
  const stopped = controllerWith(t, stopLog);
  await stopped.execute(req({ method: "click", app: "TextEdit", x: 1, y: 1 }));
  await stopped.stop();
  assert.ok(stopLog.includes("restore:31,32"), "stopped: restored before the helper is ended");

  const quitLog: string[] = [];
  const quitting = controllerWith(t, quitLog);
  await quitting.execute(req({ method: "pressKey", app: "TextEdit", key: "return" }));
  await quitting.dispose();
  assert.ok(quitLog.includes("restore:31,32"), "quit: restored");
});

test("with Unhide apps when finished off the windows stay hidden", async (t) => {
  const log: string[] = [];
  const instance = controllerWith(t, log, { unhide: false });
  await instance.execute(req({ method: "click", app: "TextEdit", x: 1, y: 1 }));
  await new Promise((resolve) => setTimeout(resolve, 120));
  await instance.stop();
  assert.ok(log.includes("hideOtherApps"));
  assert.ok(!log.includes("unhideApps"));
});

test("the setting defaults to on and is validated", () => {
  assert.equal(appSettingsSchema.parse({}).computerUseUnhideApps, true);
  assert.equal(appSettingsSchema.parse({ computerUseUnhideApps: false }).computerUseUnhideApps, false);
  assert.equal(appSettingsPatchSchema.parse({ computerUseUnhideApps: false }).computerUseUnhideApps, false);
});
