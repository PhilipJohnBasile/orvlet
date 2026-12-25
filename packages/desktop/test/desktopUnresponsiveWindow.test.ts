// Run with: node --import tsx --test packages/desktop/test/desktopUnresponsiveWindow.test.ts
// Hung main window prompt (specs/standalone-desktop.md, "Crash and hung-window recovery").
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildUnresponsiveWindowDialogPlan,
  createRendererCrashRecoveryController,
  RELOAD_KILL_EXPECTATION_MS,
  UNRESPONSIVE_WINDOW_GRACE_MS,
  UNRESPONSIVE_WINDOW_REASK_MS,
  type CrashRecoveryDialogOptions,
  type CrashRecoveryWindowLike,
  type UnresponsiveWindowDialogOptions,
} from "../src/main/desktopCrashRecovery.js";

type Options = CrashRecoveryDialogOptions | UnresponsiveWindowDialogOptions;

function fakeWindow(id: number) {
  const state = { destroyed: false, crashed: false, reloads: 0, kills: 0 };
  const win: CrashRecoveryWindowLike = {
    id,
    isDestroyed: () => state.destroyed,
    isMinimized: () => false,
    restore: () => undefined,
    show: () => undefined,
    webContents: {
      isCrashed: () => state.crashed,
      reload: () => { state.reloads += 1; },
      forcefullyCrashRenderer: () => { state.kills += 1; },
    },
  };
  return { win, state };
}

function harness() {
  const timers: { ms: number; run: () => void; cleared: boolean }[] = [];
  const dialogs: { options: Options; signal?: AbortSignal; answer: (response: number) => void }[] = [];
  const calls = { relaunch: 0, exit: 0 };
  const controller = createRendererCrashRecoveryController({
    relaunch: () => { calls.relaunch += 1; },
    exit: () => { calls.exit += 1; },
    showMessageBox: (_win, options, signal) =>
      new Promise((resolve, reject) => {
        dialogs.push({ options, signal, answer: (response) => resolve({ response }) });
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    setTimer: (run, ms) => { const timer = { ms, run, cleared: false }; timers.push(timer); return timer; },
    clearTimer: (handle) => { (handle as { cleared: boolean }).cleared = true; },
  });
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const fireLast = async () => {
    const timer = timers.at(-1)!;
    assert.equal(timer.cleared, false);
    timer.run();
    await settle();
  };
  return { controller, timers, dialogs, calls, logger, fireLast };
}
const settle = () => new Promise((done) => setImmediate(done));

test("the plan offers Wait (default and cancel), Reload Window and Restart Orvlet in English", () => {
  const plan = buildUnresponsiveWindowDialogPlan();
  assert.deepEqual(plan.options.buttons, ["Wait", "Reload Window", "Restart Orvlet"]);
  assert.deepEqual(plan.actions, ["wait", "reload", "restart"]);
  assert.equal(plan.options.defaultId, 0);
  assert.equal(plan.options.cancelId, 0);
  assert.equal(plan.options.type, "warning");
  assert.equal(plan.options.message, "This Orvlet window is not responding");
  assert.match(plan.options.detail, /may lose unsaved changes in this window/);
  assert.match(plan.options.detail, /stops tasks that are running in other Orvlet windows/);
});

test("the prompt appears only after the grace period and only for main windows", async () => {
  const h = harness();
  const aux = fakeWindow(2);
  h.controller.handleUnresponsive({ window: aux.win, isMainWindow: false, isQuitting: () => false, logger: h.logger });
  assert.equal(h.timers.length, 0, "auxiliary windows get no prompt");
  const main = fakeWindow(1);
  h.controller.handleUnresponsive({ window: main.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  h.controller.handleUnresponsive({ window: main.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  assert.equal(h.timers.length, 1, "a repeated event does not stack timers");
  assert.equal(h.timers[0]!.ms, UNRESPONSIVE_WINDOW_GRACE_MS);
  assert.equal(h.dialogs.length, 0);
  await h.fireLast();
  assert.equal(h.dialogs.length, 1);
  assert.equal(h.controller.getState().unresponsiveDialogOpen, true);
});

test("responding during the grace period shows nothing", async () => {
  const h = harness();
  const main = fakeWindow(1);
  h.controller.handleUnresponsive({ window: main.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  h.controller.handleResponsive(main.win, h.logger);
  assert.equal(h.timers[0]!.cleared, true);
  assert.equal(h.controller.getState().pendingUnresponsiveWindows, 0);
});

test("responding while the prompt is open closes it and takes no action", async () => {
  const h = harness();
  const main = fakeWindow(1);
  h.controller.handleUnresponsive({ window: main.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  await h.fireLast();
  h.controller.handleResponsive(main.win, h.logger);
  await settle();
  assert.equal(h.dialogs[0]!.signal?.aborted, true);
  assert.equal(main.state.reloads, 0);
  assert.equal(h.calls.relaunch, 0);
  assert.equal(h.controller.getState().unresponsiveDialogOpen, false);
});

test("Wait asks again only after the longer re-ask delay", async () => {
  const h = harness();
  const main = fakeWindow(1);
  h.controller.handleUnresponsive({ window: main.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  await h.fireLast();
  h.dialogs[0]!.answer(0);
  await settle();
  assert.equal(h.timers.length, 2);
  assert.equal(h.timers[1]!.ms, UNRESPONSIVE_WINDOW_REASK_MS);
  assert.ok(UNRESPONSIVE_WINDOW_REASK_MS > UNRESPONSIVE_WINDOW_GRACE_MS, "waiting never becomes a fast loop");
  await h.fireLast();
  assert.equal(h.dialogs.length, 2);
  assert.equal(main.state.reloads + h.calls.relaunch, 0);
});

test("Reload Window ends the hung renderer, reloads, and that exit is not shown as a crash", async () => {
  const h = harness();
  const main = fakeWindow(1);
  h.controller.handleUnresponsive({ window: main.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  await h.fireLast();
  h.dialogs[0]!.answer(1);
  await settle();
  assert.equal(main.state.kills, 1);
  assert.equal(main.state.reloads, 1);
  main.state.crashed = true;
  await h.controller.handleRenderProcessGone({
    window: main.win,
    details: { reason: "killed", exitCode: 2 },
    isMainWindow: true,
    isQuitting: () => false,
    logger: h.logger,
  });
  assert.equal(h.dialogs.length, 1, "no crash prompt for the intended kill");
  assert.equal(h.controller.getState().pendingUnresponsiveWindows, 0);
});

test("a reload mark that never saw its gone event expires and cannot hide a later real crash", async () => {
  const h = harness();
  const main = fakeWindow(1);
  h.controller.handleUnresponsive({ window: main.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  await h.fireLast();
  h.dialogs[0]!.answer(1);
  await settle();
  assert.equal(main.state.kills, 1);
  // Electron never reported the forced kill; the expectation timer runs out.
  const expectation = h.timers.at(-1)!;
  assert.equal(expectation.ms, RELOAD_KILL_EXPECTATION_MS);
  expectation.run();
  main.state.crashed = true;
  void h.controller.handleRenderProcessGone({
    window: main.win,
    details: { reason: "killed", exitCode: 2 },
    isMainWindow: true,
    isQuitting: () => false,
    logger: h.logger,
  });
  await settle();
  assert.equal(h.dialogs.length, 2, "the later exit gets the crash prompt");
});

test("only a killed exit matches the reload mark; a real crash right after Reload still prompts", async () => {
  const h = harness();
  const main = fakeWindow(1);
  h.controller.handleUnresponsive({ window: main.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  await h.fireLast();
  h.dialogs[0]!.answer(1);
  await settle();
  const expectation = h.timers.at(-1)!;
  main.state.crashed = true;
  void h.controller.handleRenderProcessGone({
    window: main.win,
    details: { reason: "crashed", exitCode: 11 },
    isMainWindow: true,
    isQuitting: () => false,
    logger: h.logger,
  });
  await settle();
  assert.equal(h.dialogs.length, 2, "a crash is never taken for the intended kill");
  assert.equal(expectation.cleared, true, "the mark is gone once a gone event was seen");
});

test("Restart Orvlet relaunches and exits", async () => {
  const h = harness();
  const main = fakeWindow(1);
  h.controller.handleUnresponsive({ window: main.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  await h.fireLast();
  h.dialogs[0]!.answer(2);
  await settle();
  assert.deepEqual(h.calls, { relaunch: 1, exit: 1 });
  assert.equal(main.state.reloads, 0);
});

test("no prompt while quitting, and a crash replaces an open hung-window prompt", async () => {
  const h = harness();
  const quitting = fakeWindow(1);
  let isQuitting = false;
  h.controller.handleUnresponsive({ window: quitting.win, isMainWindow: true, isQuitting: () => isQuitting, logger: h.logger });
  isQuitting = true;
  await h.fireLast();
  assert.equal(h.dialogs.length, 0, "quit started during the grace period");

  const main = fakeWindow(2);
  h.controller.handleUnresponsive({ window: main.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  await h.fireLast();
  assert.equal(h.dialogs.length, 1);
  main.state.crashed = true;
  const crash = h.controller.handleRenderProcessGone({
    window: main.win,
    details: { reason: "crashed", exitCode: 11 },
    isMainWindow: true,
    isQuitting: () => false,
    logger: h.logger,
  });
  await settle();
  assert.equal(h.dialogs[0]!.signal?.aborted, true, "the hung-window prompt closed");
  assert.equal(h.dialogs.length, 2);
  assert.equal(h.dialogs[1]!.options.message, "This Orvlet window stopped unexpectedly");
  h.dialogs[1]!.answer(2);
  await crash;
  assert.equal(main.state.reloads, 0, "the late hung-window answer never acts");
});

test("no hung-window prompt while the crash prompt is open", async () => {
  const h = harness();
  const crashed = fakeWindow(1);
  crashed.state.crashed = true;
  const crash = h.controller.handleRenderProcessGone({
    window: crashed.win,
    details: { reason: "crashed", exitCode: 11 },
    isMainWindow: true,
    isQuitting: () => false,
    logger: h.logger,
  });
  await settle();
  const hung = fakeWindow(2);
  h.controller.handleUnresponsive({ window: hung.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  await h.fireLast();
  assert.equal(h.dialogs.length, 1, "only the crash prompt");
  h.dialogs[0]!.answer(2);
  await crash;
});

test("a second hung window is asked once the first prompt closes, not forgotten", async () => {
  const h = harness();
  const first = fakeWindow(1);
  const second = fakeWindow(2);
  h.controller.handleUnresponsive({ window: first.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  await h.fireLast();
  assert.equal(h.dialogs.length, 1);
  h.controller.handleUnresponsive({ window: second.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  await h.fireLast();
  assert.equal(h.dialogs.length, 1, "never two prompts at once");
  assert.equal(h.controller.getState().pendingUnresponsiveWindows, 2, "the second window is still tracked");
  // The first window responds; its prompt closes.
  h.controller.handleResponsive(first.win, h.logger);
  await settle();
  await h.fireLast();
  assert.equal(h.dialogs.length, 2, "the second window now gets its prompt");
  h.dialogs[1]!.answer(0);
  await settle();
});

test("a crash in another window closes the open hung-window prompt and asks it again later", async () => {
  const h = harness();
  const hung = fakeWindow(1);
  h.controller.handleUnresponsive({ window: hung.win, isMainWindow: true, isQuitting: () => false, logger: h.logger });
  await h.fireLast();
  assert.equal(h.dialogs.length, 1);
  const crashed = fakeWindow(2);
  crashed.state.crashed = true;
  const crash = h.controller.handleRenderProcessGone({
    window: crashed.win,
    details: { reason: "crashed", exitCode: 11 },
    isMainWindow: true,
    isQuitting: () => false,
    logger: h.logger,
  });
  await settle();
  assert.equal(h.dialogs[0]!.signal?.aborted, true, "the hung-window prompt closed for the crash prompt");
  assert.equal(h.dialogs.length, 2);
  assert.equal(h.dialogs[1]!.options.message, "This Orvlet window stopped unexpectedly");
  assert.equal(hung.state.reloads + hung.state.kills, 0, "closing the prompt took no action");
  assert.equal(h.controller.getState().pendingUnresponsiveWindows, 1, "the hung window is still tracked");
  // While the crash prompt is open, the re-armed hung prompt waits.
  await h.fireLast();
  assert.equal(h.dialogs.length, 2);
  h.dialogs[1]!.answer(2);
  await crash;
  await h.fireLast();
  assert.equal(h.dialogs.length, 3, "the still-hung window is asked again");
  assert.equal(h.dialogs[2]!.options.message, "This Orvlet window is not responding");
  h.dialogs[2]!.answer(0);
  await settle();
});
