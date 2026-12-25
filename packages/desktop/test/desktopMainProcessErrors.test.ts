// Run with: node --import tsx --test packages/desktop/test/desktopMainProcessErrors.test.ts
// Main process errors (specs/standalone-desktop.md, "Main process errors").
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  buildMainProcessErrorPromptPlan,
  confirmStalledRestart,
  restartAfterMainError,
  createMainProcessErrorHandler,
  describeMainProcessError,
  installMainProcessErrorHandlers,
  MAIN_ERROR_PROMPT_COOLDOWN_MS,
  type MainProcessErrorPromptOptions,
} from "../src/main/desktopMainProcessErrors.js";

const HOME = "/Users/someone";
const settle = () => new Promise((done) => setImmediate(done));

function harness(overrides: { ready?: boolean; restartResult?: boolean | Error } = {}) {
  const events: string[] = [];
  const records: { args: unknown[] }[] = [];
  const prompts: { options: MainProcessErrorPromptOptions; answer: (response: number) => void }[] = [];
  const errorBoxes: { title: string; content: string }[] = [];
  const state = { ready: overrides.ready ?? true, quitting: false, clock: 1_000, restarts: 0 };
  const handler = createMainProcessErrorHandler({
    logger: {
      info: (...args) => { events.push(`info:${String(args[0])}`); },
      error: (...args) => { events.push("record"); records.push({ args }); },
    },
    flushLogsSync: () => { events.push("flush"); },
    isReady: () => state.ready,
    isQuitting: () => state.quitting,
    showMessageBox: (options) =>
      new Promise((resolve) => {
        events.push("prompt");
        prompts.push({ options, answer: (response) => resolve({ response }) });
      }),
    showErrorBox: (title, content) => { events.push("errorBox"); errorBoxes.push({ title, content }); },
    restart: async () => {
      state.restarts += 1;
      const result = overrides.restartResult ?? true;
      if (result instanceof Error) throw result;
      return result;
    },
    logDirectory: () => `${HOME}/.orvlet/v2/logs`,
    homeDirectory: HOME,
    now: () => state.clock,
  });
  return { handler, events, records, prompts, errorBoxes, state };
}

test("the prompt is plain English with Restart Orvlet as default and Keep Running as cancel", () => {
  const plan = buildMainProcessErrorPromptPlan("/logs");
  assert.deepEqual(plan.options.buttons, ["Restart Orvlet", "Keep Running"]);
  assert.deepEqual(plan.actions, ["restart", "keep-running"]);
  assert.equal(plan.options.defaultId, 0);
  assert.equal(plan.options.cancelId, 1);
  assert.equal(plan.options.message, "Orvlet ran into a problem");
  assert.match(plan.options.detail, /local log in \/logs/);
  assert.match(plan.options.detail, /Nothing was sent anywhere/);
});

test("an error is recorded scrubbed: home directory as ~, truncated message, bounded stack", () => {
  const error = new Error(`could not open ${HOME}/secret/project.txt ${"x".repeat(2_000)}`);
  (error as { code?: string }).code = "ENOENT";
  error.stack = ["Error: boom", ...Array.from({ length: 30 }, (_, i) => `    at fn${i} (${HOME}/app/main.js:${i}:1)`)].join("\n");
  const described = describeMainProcessError(error, HOME);
  assert.equal(described.name, "Error");
  assert.equal(described.code, "ENOENT");
  assert.ok(!described.message!.includes(HOME));
  assert.ok(described.message!.startsWith("could not open ~/secret/project.txt"));
  assert.ok(described.message!.length <= 1_001);
  assert.ok(!described.stack!.includes(HOME));
  assert.ok(described.stack!.includes("fn11"));
  assert.ok(!described.stack!.includes("fn12"), "only the first 12 stack lines");
  assert.deepEqual(describeMainProcessError({ token: "abc" }), { type: "object" }, "objects are recorded by type only");
  assert.deepEqual(describeMainProcessError(null), { type: "null" });
});

test("an uncaught exception records, flushes, then shows exactly one prompt", async () => {
  const h = harness();
  h.handler.handleUncaughtException(new Error("boom"), "uncaughtException");
  await settle();
  assert.deepEqual(h.events.slice(0, 3), ["record", "flush", "prompt"]);
  assert.equal(h.prompts.length, 1);
  // Re-entry while the prompt is open: recorded and flushed, but no second prompt.
  h.handler.handleUncaughtException(new Error("again"));
  await settle();
  assert.equal(h.prompts.length, 1);
  assert.equal(h.records.length, 2);
  assert.equal(h.handler.getState().promptOpen, true);
  h.prompts[0]!.answer(1);
  await settle();
  assert.equal(h.handler.getState().promptOpen, false);
});

test("Keep Running starts a cooldown; the next prompt can appear only after it", async () => {
  const h = harness();
  h.handler.handleUncaughtException(new Error("boom"));
  await settle();
  h.prompts[0]!.answer(1);
  await settle();
  assert.equal(h.state.restarts, 0, "Keep Running never restarts or exits");
  h.state.clock += MAIN_ERROR_PROMPT_COOLDOWN_MS - 1;
  h.handler.handleUncaughtException(new Error("within cooldown"));
  await settle();
  assert.equal(h.prompts.length, 1, "no prompt loop");
  assert.equal(h.records.length, 2, "still recorded");
  h.state.clock += 2;
  h.handler.handleUncaughtException(new Error("after cooldown"));
  await settle();
  assert.equal(h.prompts.length, 2);
  h.prompts[1]!.answer(1);
  await settle();
});

test("Restart Orvlet goes through the normal restart path; later errors are only recorded", async () => {
  const h = harness({ restartResult: true });
  h.handler.handleUncaughtException(new Error("boom"));
  await settle();
  h.prompts[0]!.answer(0);
  await settle();
  assert.equal(h.state.restarts, 1);
  assert.equal(h.handler.getState().restartInProgress, true);
  h.handler.handleUncaughtException(new Error("during restart"));
  await settle();
  assert.equal(h.prompts.length, 1);
});

test("a cancelled restart (quit-while-tasks Cancel) keeps Orvlet running with a cooldown", async () => {
  const h = harness({ restartResult: false });
  h.handler.handleUncaughtException(new Error("boom"));
  await settle();
  h.prompts[0]!.answer(0);
  await settle();
  assert.equal(h.state.restarts, 1);
  assert.equal(h.handler.getState().restartInProgress, false);
  h.handler.handleUncaughtException(new Error("soon after"));
  await settle();
  assert.equal(h.prompts.length, 1, "no immediate second prompt");
  assert.ok(h.events.some((event) => event.includes("keeps running")));
});

test("a failing restart is recorded and never throws", async () => {
  const h = harness({ restartResult: new Error("restart failed") });
  h.handler.handleUncaughtException(new Error("boom"));
  await settle();
  h.prompts[0]!.answer(0);
  await settle();
  assert.equal(h.handler.getState().restartInProgress, false);
  assert.equal(h.records.length, 2);
});

test("during quit an error is recorded and flushed, with no prompt", async () => {
  const h = harness();
  h.state.quitting = true;
  h.handler.handleUncaughtException(new Error("boom"));
  await settle();
  assert.deepEqual(h.events.slice(0, 2), ["record", "flush"]);
  assert.equal(h.prompts.length + h.errorBoxes.length, 0);
});

test("before the app is ready the first error shows one plain error box, later ones are recorded", async () => {
  const h = harness({ ready: false });
  h.handler.handleUncaughtException(new Error("early"));
  h.handler.handleUncaughtException(new Error("early again"));
  await settle();
  assert.equal(h.errorBoxes.length, 1);
  assert.equal(h.prompts.length, 0);
  assert.match(h.errorBoxes[0]!.content, /Nothing was sent anywhere/);
  assert.equal(h.records.length, 2);
});

test("an error before Main's quit state exists still shows the startup error box", async () => {
  // Main installs the handler before its quit flags are declared; reading them then throws.
  const errorBoxes: string[] = [];
  const handler = createMainProcessErrorHandler({
    logger: { info: () => undefined, error: () => undefined },
    flushLogsSync: () => undefined,
    isReady: () => { throw new ReferenceError("Cannot access 'app' before initialization"); },
    isQuitting: () => { throw new ReferenceError("Cannot access 'forceQuitRef' before initialization"); },
    showMessageBox: async () => ({ response: 1 }),
    showErrorBox: (title) => { errorBoxes.push(title); },
    restart: async () => true,
    logDirectory: () => "/logs",
  });
  handler.handleUncaughtException(new Error("early"));
  await settle();
  assert.deepEqual(errorBoxes, ["Orvlet ran into a problem while starting"]);
});

test("an unhandled rejection is recorded without a prompt", async () => {
  const h = harness();
  h.handler.handleUnhandledRejection(new Error(`rejected in ${HOME}/x`));
  await settle();
  assert.equal(h.prompts.length, 0);
  assert.equal(h.records.length, 1);
  assert.ok(!JSON.stringify(h.records[0]!.args).includes(HOME));
});

test("the handler never throws, even when logging and flushing fail", () => {
  const handler = createMainProcessErrorHandler({
    logger: { info: () => { throw new Error("log"); }, error: () => { throw new Error("log"); } },
    flushLogsSync: () => { throw new Error("flush"); },
    isReady: () => true,
    isQuitting: () => true,
    showMessageBox: async () => ({ response: 1 }),
    showErrorBox: () => undefined,
    restart: async () => true,
    logDirectory: () => "/logs",
  });
  assert.doesNotThrow(() => handler.handleUncaughtException(new Error("boom")));
  assert.doesNotThrow(() => handler.handleUnhandledRejection("x"));
});

test("install registers both process listeners", async () => {
  const h = harness();
  const fakeProcess = new EventEmitter();
  installMainProcessErrorHandlers(fakeProcess as never, h.handler);
  fakeProcess.emit("unhandledRejection", new Error("rejected"));
  fakeProcess.emit("uncaughtException", new Error("thrown"), "uncaughtException");
  await settle();
  assert.equal(h.records.length, 2);
  assert.equal(h.prompts.length, 1);
  h.prompts[0]!.answer(1);
  await settle();
});

test("a stalled Main restart only bypasses cleanup after explicit confirmation", async () => {
  const cleanup = Promise.withResolvers<void>();
  const launches: boolean[] = [];
  let warnings = 0;
  const restart = restartAfterMainError({
    prepareQuit: () => cleanup.promise,
    confirmForce: async () => ++warnings === 2,
    relaunch: (force) => launches.push(force),
  }, 5);
  await restart;
  assert.equal(warnings, 2, "Wait leaves cleanup running and offers a later choice");
  assert.deepEqual(launches, [true]);
  cleanup.resolve();
  await settle();
  assert.deepEqual(launches, [true], "late cleanup cannot relaunch again");
});

test("normal cleanup dismisses a pending delayed-restart warning", async () => {
  const cleanup = Promise.withResolvers<void>();
  const prompt = Promise.withResolvers<boolean>();
  const launches: boolean[] = [];
  let dismissed = false;
  await restartAfterMainError({
    prepareQuit: () => cleanup.promise,
    confirmForce: (signal) => {
      signal.addEventListener("abort", () => { dismissed = true; });
      cleanup.resolve();
      return prompt.promise;
    },
    relaunch: (force) => launches.push(force),
  }, 5);
  assert.equal(dismissed, true);
  prompt.resolve(true);
  await settle();
  assert.deepEqual(launches, [false]);
});

test("fast cleanup never opens the delayed-restart warning", async () => {
  const launches: boolean[] = [];
  await restartAfterMainError({
    prepareQuit: async () => {},
    confirmForce: async () => assert.fail("unexpected warning"),
    relaunch: (force) => launches.push(force),
  });
  assert.deepEqual(launches, [false]);
});

test("a stalled restart uses the focused visible main window and never prompts without a parent", async () => {
  const window = (shown = true, focused = false, destroyed = false) => ({
    isDestroyed: () => destroyed, isVisible: () => shown, isFocused: () => focused,
  });
  const background = window();
  const focus = window(true, true);
  const controller = new AbortController();
  let shows = 0;
  const ask = async (parent: typeof focus, options: { signal: AbortSignal; defaultId: number }) => {
    shows++;
    assert.equal(parent, focus);
    assert.equal(options.signal, controller.signal);
    assert.equal(options.defaultId, 0);
    return { response: 1 };
  };
  const unavailable = [window(false, true), window(true, true, true)];
  assert.equal(await confirmStalledRestart(unavailable, controller.signal, ask), false);
  assert.equal(await confirmStalledRestart([...unavailable, background, focus], controller.signal, ask), true);
  assert.equal(await confirmStalledRestart([background], controller.signal, async (win) => {
    assert.equal(win, background);
    return { response: 0 };
  }), false);
  controller.abort();
  assert.equal(await confirmStalledRestart([focus], controller.signal, ask), false);
  assert.equal(shows, 1);
});

test("a stalled user-confirmed restart can offer Wait with the last main window hidden", async () => {
  let shown = false;
  const hidden = {
    isDestroyed: () => false, isVisible: () => shown, isFocused: () => false,
    showInactive: () => { shown = true; },
  };
  let asked = false;
  const signal = new AbortController().signal;
  const answer = await confirmStalledRestart([hidden], signal, async (parent) => {
    assert.equal(parent, hidden);
    assert.ok(shown);
    asked = true;
    return { response: 0 };
  });
  assert.equal(answer, false);
  assert.ok(asked);
  shown = false;
  await confirmStalledRestart([hidden], AbortSignal.abort(), async () => { throw new Error("cancelled"); });
  assert.equal(shown, false);
});

test("a stalled restart restores a minimized parent only when no other window is visible", async () => {
  let minimized = true;
  const window = {
    isDestroyed: () => false, isVisible: () => true, isFocused: () => false,
    isMinimized: () => minimized, showInactive: () => { minimized = false; },
  };
  const visible = { ...window, isMinimized: () => false };
  const { signal } = new AbortController();
  const parents: typeof window[] = [];
  const ask = async (parent: typeof window) => { parents.push(parent); return { response: 0 }; };
  await confirmStalledRestart([window, visible], signal, ask);
  assert.ok(parents[0] === visible);
  assert.equal(minimized, true);
  await confirmStalledRestart([window], signal, ask);
  assert.equal(minimized, false);
  assert.ok(parents[1] === window);
});
