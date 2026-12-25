import assert from "node:assert/strict";
import test from "node:test";
import {
  appLockSettingsFromManagedPolicy,
  createDesktopAppLockV153Row1025,
  type DesktopAppLockDependencies,
  type DesktopAppLockWindow,
} from "../packages/desktop/src/main/desktopAppLockV153Row1025.ts";

class FakeWindow implements DesktopAppLockWindow {
  visible = true;
  destroyed = false;
  opacity = 0.8;
  readonly listeners = new Map<string, Set<() => void>>();

  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  getOpacity() { return this.opacity; }
  setOpacity(value: number) { this.opacity = value; }
  hide() { this.visible = false; }
  show() {
    this.visible = true;
    for (const listener of this.listeners.get("show") ?? []) listener();
  }
  on(event: string, listener: () => void) {
    const listeners = this.listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return () => listeners.delete(listener);
  }
  close() {
    this.destroyed = true;
    for (const listener of this.listeners.get("closed") ?? []) listener();
  }
}

function harness(options: {
  platform?: NodeJS.Platform;
  windows?: FakeWindow[];
  canPrompt?: () => boolean | Promise<boolean>;
  prompt?: (reason: string) => Promise<void>;
  idleSeconds?: () => number;
  mayPrompt?: () => boolean;
} = {}) {
  const windows = options.windows ?? [];
  const handlers = {
    windowCreated: new Set<(window: DesktopAppLockWindow) => void>(),
    activate: new Set<() => void>(),
    screenLocked: new Set<() => void>(),
    screenUnlocked: new Set<() => void>(),
    intervals: new Set<() => void>(),
  };
  const calls: string[] = [];
  const warnings: string[] = [];
  let now = 0;
  const dependencies: DesktopAppLockDependencies = {
    platform: options.platform ?? "darwin",
    windows: () => windows,
    onWindowCreated: (handler) => {
      handlers.windowCreated.add(handler);
      return () => handlers.windowCreated.delete(handler);
    },
    onWindowShow: (window, handler) => (window as FakeWindow).on("show", handler),
    onWindowClosed: (window, handler) => (window as FakeWindow).on("closed", handler),
    onActivate: (handler) => {
      handlers.activate.add(handler);
      return () => handlers.activate.delete(handler);
    },
    onScreenLocked: (handler) => {
      handlers.screenLocked.add(handler);
      return () => handlers.screenLocked.delete(handler);
    },
    onScreenUnlocked: (handler) => {
      handlers.screenUnlocked.add(handler);
      return () => handlers.screenUnlocked.delete(handler);
    },
    canAuthenticate: options.canPrompt ?? (() => true),
    authenticate: options.prompt ?? (async (reason) => { calls.push(reason); }),
    cancelAuthentication: () => { calls.push("cancel-authentication"); },
    ...(options.mayPrompt ? { mayPromptTouchID: options.mayPrompt } : {}),
    systemIdleSeconds: options.idleSeconds ?? (() => 0),
    setInterval: (handler) => {
      handlers.intervals.add(handler);
      return handler;
    },
    clearInterval: (timer) => { handlers.intervals.delete(timer as () => void); },
    now: () => now,
    logger: { info: (message) => calls.push(message), warn: (message) => warnings.push(message) },
  };
  return {
    windows,
    dependencies,
    handlers,
    calls,
    warnings,
    setNow(value: number) { now = value; },
    createWindow(window: FakeWindow) {
      windows.push(window);
      for (const handler of handlers.windowCreated) handler(window);
    },
    controller(initial: { appLockEnabled?: boolean; appLockIdleMinutes?: number } = {}) {
      return createDesktopAppLockV153Row1025(dependencies, initial);
    },
  };
}

async function settle() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("an enabled startup locks existing and newly created windows before Touch ID succeeds", async () => {
  let allowUnlock!: () => void;
  const first = new FakeWindow();
  const second = new FakeWindow();
  const h = harness({
    windows: [first],
    prompt: async (reason) => {
      hCalls.push(reason);
      await new Promise<void>((resolve) => { allowUnlock = resolve; });
    },
  });
  const hCalls: string[] = [];
  const lock = h.controller({ appLockEnabled: true });
  assert.deepEqual(lock.status(), { enabled: true, locked: true, idleMinutes: 5, authenticating: true });
  assert.equal(first.isVisible(), false);
  assert.equal(first.getOpacity(), 0);

  h.createWindow(second);
  second.show();
  assert.equal(second.isVisible(), false);
  assert.equal(second.getOpacity(), 0);

  allowUnlock();
  await settle();
  assert.equal(lock.status().locked, false);
  assert.equal(first.isVisible(), true);
  assert.equal(first.getOpacity(), 0.8);
  assert.equal(second.isVisible(), true);
  assert.equal(second.getOpacity(), 0.8);
  assert.deepEqual(hCalls, ["unlock Orvlet"]);
  lock.dispose();
});

test("cancelled Touch ID keeps windows hidden; activation retries and success restores them", async () => {
  let attempts = 0;
  const window = new FakeWindow();
  const h = harness({
    windows: [window],
    prompt: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("cancelled");
    },
  });
  const lock = h.controller({ appLockEnabled: true, appLockIdleMinutes: 12 });
  await settle();
  assert.equal(lock.status().locked, true);
  assert.equal(window.isVisible(), false);

  h.setNow(4_000);
  for (const listener of h.handlers.activate) listener();
  await settle();
  assert.equal(attempts, 2);
  assert.equal(lock.status().locked, false);
  assert.equal(window.isVisible(), true);
  assert.equal(window.getOpacity(), 0.8);
  lock.dispose();
});

test("successful Touch ID preserves windows that were not visible and did not request to show", async () => {
  const existingHidden = new FakeWindow();
  existingHidden.visible = false;
  const h = harness({ windows: [existingHidden] });
  const lock = h.controller({ appLockEnabled: true });
  const newHidden = new FakeWindow();
  newHidden.visible = false;
  h.createWindow(newHidden);
  await settle();

  assert.equal(lock.status().locked, false);
  assert.equal(existingHidden.isVisible(), false);
  assert.equal(newHidden.isVisible(), false);
  lock.dispose();
});

test("a screen lock invalidates an in-flight prompt and retries after screen unlock", async () => {
  const window = new FakeWindow();
  let attempts = 0;
  let finishFirstPrompt!: () => void;
  const h = harness({
    windows: [window],
    prompt: async () => {
      attempts += 1;
      if (attempts === 1) await new Promise<void>((resolve) => { finishFirstPrompt = resolve; });
    },
  });
  const lock = h.controller({ appLockEnabled: true });

  for (const listener of h.handlers.screenLocked) listener();
  for (const listener of h.handlers.screenUnlocked) listener();
  assert.equal(attempts, 1, "screen unlock waits for the older native prompt to finish");

  finishFirstPrompt();
  await settle();
  assert.equal(attempts, 2);
  assert.equal(lock.status().locked, false);
  assert.equal(window.isVisible(), true);
  lock.dispose();
});

test("idle and macOS screen-lock events require Touch ID and cancellation does not reveal content", async () => {
  const window = new FakeWindow();
  let idle = 0;
  let attempts = 0;
  const h = harness({
    windows: [window],
    idleSeconds: () => idle,
    prompt: async () => {
      attempts += 1;
      if (attempts > 1) throw new Error("cancelled");
    },
  });
  const lock = h.controller({ appLockEnabled: true, appLockIdleMinutes: 1 });
  await settle();
  assert.equal(lock.status().locked, false);
  assert.equal(attempts, 1);

  h.setNow(60_000);
  idle = 60;
  for (const tick of h.handlers.intervals) tick();
  await settle();
  assert.equal(lock.status().locked, true);
  assert.equal(window.isVisible(), false);
  assert.equal(attempts, 2);

  const beforeScreenLockAttempt = attempts;
  for (const listener of h.handlers.screenLocked) listener();
  assert.equal(attempts, beforeScreenLockAttempt);
  h.setNow(64_000);
  for (const listener of h.handlers.screenUnlocked) listener();
  await settle();
  assert.equal(attempts, beforeScreenLockAttempt + 1);
  assert.equal(lock.status().locked, true);
  assert.equal(window.isVisible(), false);
  lock.dispose();
});

test("unsupported platforms and unavailable Touch ID never unlock through a confirmation fallback", async () => {
  const unsupportedWindow = new FakeWindow();
  const unsupported = harness({ platform: "win32", windows: [unsupportedWindow] });
  const unsupportedLock = unsupported.controller({ appLockEnabled: true });
  assert.deepEqual(unsupportedLock.status(), { enabled: false, locked: false, idleMinutes: 5, authenticating: false });
  assert.equal(unsupportedWindow.isVisible(), true);
  unsupportedLock.dispose();

  const noTouchIdWindow = new FakeWindow();
  const noTouchId = harness({ windows: [noTouchIdWindow], canPrompt: () => false });
  const noTouchIdLock = noTouchId.controller({ appLockEnabled: true });
  await settle();
  assert.equal(noTouchIdLock.status().locked, true);
  assert.equal(noTouchIdWindow.isVisible(), false);
  assert.ok(noTouchId.warnings.some((message) => message.includes("Touch ID and password authentication are unavailable")));
  noTouchIdLock.dispose();
});

test("lock state listeners and isLocked follow every transition; requestUnlock asks for Touch ID", async () => {
  const window = new FakeWindow();
  let attempts = 0;
  const h = harness({
    windows: [window],
    idleSeconds: () => 120,
    prompt: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("cancelled");
    },
  });
  const lock = h.controller({ appLockEnabled: true, appLockIdleMinutes: 1 });
  const seen: boolean[] = [];
  lock.onLockStateChange((locked) => seen.push(locked));
  assert.equal(lock.isLocked(), true, "an enabled launch starts locked");
  await settle();
  assert.equal(attempts, 1);
  assert.equal(lock.isLocked(), true, "cancellation keeps it locked");

  // A notification click or Open Orvlet right after a cancellation does not re-prompt at once.
  lock.requestUnlock();
  await settle();
  assert.equal(attempts, 1);
  h.setNow(5_000);
  lock.requestUnlock();
  await settle();
  assert.equal(attempts, 2);
  assert.equal(lock.isLocked(), false);
  assert.deepEqual(seen, [false]);

  // The idle timeout locks again and listeners hear it before the next prompt is answered.
  h.setNow(5_000 + 60_000);
  for (const tick of h.handlers.intervals) tick();
  await settle();
  assert.deepEqual(seen, [false, true, false]);
  assert.equal(window.isVisible(), true);
  lock.dispose();
});

test("background acceptance mode locks without asking for Touch ID and never unlocks", async () => {
  const first = new FakeWindow();
  let prompts = 0;
  const h = harness({
    windows: [first],
    mayPrompt: () => false,
    prompt: async () => {
      prompts += 1;
    },
  });
  const lock = h.controller({ appLockEnabled: true });
  await settle();
  assert.equal(lock.isLocked(), true);
  assert.equal(first.isVisible(), false);
  assert.equal(first.getOpacity(), 0);

  const second = new FakeWindow();
  h.createWindow(second);
  second.show();
  assert.equal(second.isVisible(), false, "a new window stays hidden");

  for (const listener of h.handlers.activate) listener();
  lock.requestUnlock();
  for (const listener of h.handlers.screenLocked) listener();
  for (const listener of h.handlers.screenUnlocked) listener();
  h.setNow(10 * 60_000);
  lock.requestUnlock();
  await settle();
  assert.equal(prompts, 0, "no Touch ID sheet is ever shown");
  assert.equal(lock.isLocked(), true);
  assert.equal(first.isVisible(), false);
  assert.equal(
    h.calls.filter((line) => line.includes("background acceptance mode: Touch ID is not requested")).length,
    1,
    "the refusal is logged once",
  );
  lock.dispose();
});

test("invalid idle values use the five-minute default and disabling stops future idle checks", async () => {
  const window = new FakeWindow();
  const h = harness({ windows: [window] });
  const lock = h.controller({ appLockEnabled: false, appLockIdleMinutes: 0 });
  assert.equal(lock.status().idleMinutes, 5);
  lock.applySettings({ appLockEnabled: true, appLockIdleMinutes: 90 });
  assert.equal(lock.status().idleMinutes, 5);
  await settle();
  assert.equal(lock.status().locked, false);
  lock.applySettings({ appLockEnabled: false });
  assert.equal(lock.status().enabled, false);
  assert.equal(h.handlers.intervals.size, 0);
  lock.dispose();
});

test("a screen lock stops the native prompt in flight; an asynchronous availability check cannot prompt after it", async () => {
  const window = new FakeWindow();
  let resolveAvailability!: (value: boolean) => void;
  const prompts: string[] = [];
  const h = harness({ windows: [window], prompt: async (reason) => { prompts.push(reason); } });
  const dependencies = h.dependencies;
  dependencies.canAuthenticate = () => new Promise<boolean>((resolve) => { resolveAvailability = resolve; });
  const lock = h.controller({ appLockEnabled: true });
  for (const listener of h.handlers.screenLocked) listener();
  assert.ok(h.calls.includes("cancel-authentication"), "the screen lock stops any prompt in flight");
  resolveAvailability(true);
  await settle();
  assert.deepEqual(prompts, [], "a stale availability answer does not open a prompt while the screen is locked");
  assert.equal(lock.status().locked, true);
  assert.equal(window.isVisible(), false);
  lock.dispose();
});

test("an asynchronous availability check that reports false never prompts or unlocks", async () => {
  const window = new FakeWindow();
  let prompts = 0;
  const h = harness({
    windows: [window],
    canPrompt: async () => false,
    prompt: async () => { prompts += 1; },
  });
  const controller = h.controller({ appLockEnabled: true });
  await settle();
  assert.equal(prompts, 0);
  assert.equal(controller.isLocked(), true);
  assert.equal(window.visible, false);
  assert.ok(h.warnings.some((message) => message.includes("Touch ID and password authentication are unavailable")));
  controller.dispose();
});

test("dispose dismisses a prompt in flight", async () => {
  const h = harness({ windows: [new FakeWindow()], prompt: () => new Promise<void>(() => undefined) });
  const controller = h.controller({ appLockEnabled: true });
  await settle();
  controller.dispose();
  assert.ok(h.calls.includes("cancel-authentication"));
});

test("unreadable startup settings fall back to the administrator's managed app-lock values only", () => {
  assert.deepEqual(appLockSettingsFromManagedPolicy({ appLockEnabled: true, appLockIdleMinutes: 5, theme: "dark" }), {
    appLockEnabled: true,
    appLockIdleMinutes: 5,
  });
  assert.deepEqual(appLockSettingsFromManagedPolicy({ appLockEnabled: false }), { appLockEnabled: false });
  assert.deepEqual(appLockSettingsFromManagedPolicy({}), {});
  assert.deepEqual(appLockSettingsFromManagedPolicy({ appLockEnabled: "true", appLockIdleMinutes: Number.NaN }), {});
  for (const notPolicy of [undefined, null, [], "x", 3]) assert.deepEqual(appLockSettingsFromManagedPolicy(notPolicy), {});
});

// Restored from b7a12e6be (lost in the 2026-10-15 keep-incoming merges): dismissing the native
// prompt is best effort and can never keep the lock from engaging or the controller from disposing.
test("a failing prompt dismissal still locks on a macOS screen lock and still disposes", async () => {
  const window = new FakeWindow();
  const h = harness({ windows: [window], prompt: () => new Promise<void>(() => undefined) });
  h.dependencies.cancelAuthentication = () => {
    throw new Error("helper already gone");
  };
  const lock = h.controller({ appLockEnabled: false });
  lock.applySettings({ appLockEnabled: true });
  await settle();
  for (const listener of h.handlers.screenLocked) listener();
  assert.equal(lock.status().locked, true);
  assert.equal(window.isVisible(), false);
  assert.ok(h.warnings.some((message) => message.includes("could not dismiss the authentication prompt")));
  assert.doesNotThrow(() => lock.dispose());
  assert.equal(h.handlers.screenLocked.size, 0, "dispose finished removing its listeners");
});
