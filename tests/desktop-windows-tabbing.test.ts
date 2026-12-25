// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU verification for MAC-15 (specs/desktop-windows.md, "Opt-in native macOS window tabbing"):
// policy resolution, non-main window exclusion, createBrowserWindow wiring, app.on("new-window-for-tab")
// lifecycle, tabbed placement, and multi-window restoration across merges, detaches and closes.
// Run with: pnpm exec tsx --test tests/desktop-windows-tabbing.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import type { BrowserWindowConstructorOptions, Rectangle } from "electron";
import type { MainWindowDescriptor } from "../packages/shared/src/index.ts";
import {
  MACOS_MAIN_WINDOW_TABBING_IDENTIFIER,
  MACOS_NATIVE_WINDOW_TABBING_ENV,
  NON_TABBABLE_DESKTOP_WINDOW_KINDS,
  classifyBrowserWindowKind,
  isEligibleForNativeWindowTabbing,
  parseNativeWindowTabbingEnvOverride,
  parseNativeWindowTabbingPreference,
  readNativeWindowTabbingPreference,
  registerNativeWindowTabbingHandler,
  resolveNativeWindowTabbingEnabled,
  resolveNativeWindowTabbingOptions,
  type NativeTabbingWindowLike,
} from "../packages/desktop/src/main/desktopNativeWindowTabbing.ts";
import {
  createMainWindowTracker,
  resolveRestoredMainWindowPlacements,
  type TrackedMainWindow,
} from "../packages/desktop/src/main/desktopMainWindows.ts";
import {
  resolveTabbedWindowPlacement,
  separateIdenticalWindowPlacements,
} from "../packages/desktop/src/main/desktopWindowPlacement.ts";

const KEY_A = "11111111-2222-4333-8444-555555555551";
const KEY_B = "11111111-2222-4333-8444-555555555552";
const KEY_C = "11111111-2222-4333-8444-555555555553";
const WORK_AREA: Rectangle = { x: 0, y: 25, width: 1440, height: 875 };

const capturedWindowOptions: BrowserWindowConstructorOptions[] = [];
(globalThis as Record<string, unknown>).__orvletTabbingCapturedOptions = capturedWindowOptions;

const ELECTRON_STUBS: Record<string, string> = {
  "stub:tabbing-electron": `
    const captured = globalThis.__orvletTabbingCapturedOptions;
    export const app = { isPackaged: false };
    export const nativeTheme = { shouldUseDarkColors: true };
    export const clipboard = { writeText() {} };
    export const shell = { openExternal: async () => undefined };
    export const Menu = { buildFromTemplate: () => ({ popup() {} }), getApplicationMenu: () => null, setApplicationMenu() {} };
    export const screen = {
      getAllDisplays: () => [{ workArea: { x: 0, y: 25, width: 1440, height: 875 } }],
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
    };
    export class BrowserWindow {
      constructor(opts) {
        captured.push(opts);
        this.webContents = {
          id: captured.length,
          setZoomFactor() {},
          setWindowOpenHandler() {},
          on() {},
          once() {},
          send() {},
          isDestroyed: () => false,
          getURL: () => "file:///app/index.html",
        };
      }
      isDestroyed() { return false; }
      isFullScreen() { return false; }
      isMaximized() { return false; }
      setRepresentedFilename() {}
      setWindowButtonPosition() {}
      on() { return this; }
      once() { return this; }
      maximize() {}
    }
    export default { app, BrowserWindow, clipboard, Menu, nativeTheme, screen, shell };`,
  "stub:tabbing-host": `export function loadWindow() { return Promise.resolve(); }`,
  "stub:tabbing-artifacts": `
    export const ARTIFACT_PARTITION = "persist:artifact";
    export function applyArtifactWebviewAttach() { return false; }
    export function isArtifactGuestWebContents() { return false; }`,
  "stub:tabbing-browser-data": `export const EMBEDDED_BROWSER_PARTITION = "persist:browser";`,
  "stub:tabbing-browser-profiles": `
    export function getBrowserTaskProfiles() { return null; }
    export function isTaskBrowserPartition() { return false; }`,
  "stub:tabbing-browser-temp": `export function getBrowserTemporarySessions() { return null; }`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromChrome = context.parentURL?.includes("/desktopWindowChrome.") ?? false;
    if (specifier === "electron") return { url: "stub:tabbing-electron", shortCircuit: true };
    if (fromChrome && specifier === "./desktopHostProcess.js") return { url: "stub:tabbing-host", shortCircuit: true };
    if (fromChrome && specifier === "./artifacts/index.js") return { url: "stub:tabbing-artifacts", shortCircuit: true };
    if (fromChrome && specifier === "./browserDataManager.js") return { url: "stub:tabbing-browser-data", shortCircuit: true };
    if (fromChrome && specifier === "./browserTaskProfiles.js") return { url: "stub:tabbing-browser-profiles", shortCircuit: true };
    if (fromChrome && specifier === "./browserTemporarySessions.js") return { url: "stub:tabbing-browser-temp", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const source = ELECTRON_STUBS[url];
    if (source !== undefined) return { format: "module", source, shortCircuit: true };
    return nextLoad(url, context);
  },
});

function fakeTrackedWindow(bounds: Rectangle) {
  const listeners = new Map<string, Array<() => void>>();
  let destroyed = false;
  let maximized = false;
  const win: TrackedMainWindow & {
    bounds: Rectangle;
    emit(event: string): void;
    setMaximized(value: boolean): void;
    destroy(): void;
  } = {
    bounds,
    isDestroyed: () => destroyed,
    getNormalBounds: () => win.bounds,
    isMaximized: () => maximized,
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return win;
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) listener();
    },
    setMaximized(value) {
      maximized = value;
    },
    destroy() {
      destroyed = true;
    },
  };
  return win;
}

test("MAC-15: native window tabbing defaults to false and respects preference, env override, and platform", () => {
  const cleanEnv: Record<string, string | undefined> = {};

  assert.equal(resolveNativeWindowTabbingEnabled({ env: cleanEnv, platform: "darwin" }), false);
  const defaultOpts = resolveNativeWindowTabbingOptions({
    windowKind: "main",
    env: cleanEnv,
    platform: "darwin",
  });
  assert.deepEqual(defaultOpts, {});
  assert.equal(Object.hasOwn(defaultOpts, "tabbingIdentifier"), false);

  assert.equal(
    resolveNativeWindowTabbingEnabled({ nativeWindowTabbing: true, env: cleanEnv, platform: "darwin" }),
    true,
  );
  assert.deepEqual(
    resolveNativeWindowTabbingOptions({
      windowKind: "main",
      nativeWindowTabbing: true,
      env: cleanEnv,
      platform: "darwin",
    }),
    { tabbingIdentifier: MACOS_MAIN_WINDOW_TABBING_IDENTIFIER },
  );

  // Settings object fallback fails closed on invalid values.
  assert.equal(parseNativeWindowTabbingPreference(null), false);
  assert.equal(parseNativeWindowTabbingPreference("true"), false);
  assert.equal(parseNativeWindowTabbingPreference({ nativeWindowTabbing: "1" }), false);
  assert.equal(parseNativeWindowTabbingPreference({ nativeWindowTabbing: true }), true);
  assert.equal(
    resolveNativeWindowTabbingEnabled({
      settings: { nativeWindowTabbing: true },
      env: cleanEnv,
      platform: "darwin",
    }),
    true,
  );

  // Environment override enables for testing and can also force off.
  assert.equal(parseNativeWindowTabbingEnvOverride({ [MACOS_NATIVE_WINDOW_TABBING_ENV]: "1" }), true);
  assert.equal(parseNativeWindowTabbingEnvOverride({ [MACOS_NATIVE_WINDOW_TABBING_ENV]: "TRUE" }), true);
  assert.equal(parseNativeWindowTabbingEnvOverride({ [MACOS_NATIVE_WINDOW_TABBING_ENV]: "0" }), false);
  assert.equal(parseNativeWindowTabbingEnvOverride({ [MACOS_NATIVE_WINDOW_TABBING_ENV]: "false" }), false);
  assert.equal(parseNativeWindowTabbingEnvOverride({ [MACOS_NATIVE_WINDOW_TABBING_ENV]: "maybe" }), undefined);
  assert.equal(
    resolveNativeWindowTabbingEnabled({
      nativeWindowTabbing: false,
      env: { [MACOS_NATIVE_WINDOW_TABBING_ENV]: "1" },
      platform: "darwin",
    }),
    true,
  );
  assert.equal(
    resolveNativeWindowTabbingEnabled({
      nativeWindowTabbing: true,
      env: { [MACOS_NATIVE_WINDOW_TABBING_ENV]: "0" },
      platform: "darwin",
    }),
    false,
  );

  // Non-macOS platforms ALWAYS omit tabbingIdentifier.
  for (const platform of ["linux", "win32"] as const) {
    assert.equal(
      resolveNativeWindowTabbingEnabled({
        nativeWindowTabbing: true,
        env: { [MACOS_NATIVE_WINDOW_TABBING_ENV]: "1" },
        platform,
      }),
      false,
    );
    assert.deepEqual(
      resolveNativeWindowTabbingOptions({
        windowKind: "main",
        nativeWindowTabbing: true,
        env: { [MACOS_NATIVE_WINDOW_TABBING_ENV]: "1" },
        platform,
      }),
      {},
    );
  }
});

test("MAC-15: Quick Entry, Task, Resource Manager, Floating Preview, Companion Pet and auxiliary windows ALWAYS omit tabbingIdentifier", () => {
  assert.equal(isEligibleForNativeWindowTabbing("main"), true);
  assert.equal(classifyBrowserWindowKind({}), "main");
  assert.equal(classifyBrowserWindowKind({ windowRole: "task" }), "task");
  assert.equal(classifyBrowserWindowKind({ windowRole: "quickEntry" }), "quick-entry");
  assert.equal(classifyBrowserWindowKind({ windowKind: "floating-preview" }), "floating-preview");

  for (const windowKind of NON_TABBABLE_DESKTOP_WINDOW_KINDS) {
    assert.equal(isEligibleForNativeWindowTabbing(windowKind), false);
    const opts = resolveNativeWindowTabbingOptions({
      windowKind,
      nativeWindowTabbing: true,
      env: { [MACOS_NATIVE_WINDOW_TABBING_ENV]: "1" },
      platform: "darwin",
    });
    assert.deepEqual(opts, {}, `${windowKind} must never receive tabbingIdentifier`);
    assert.equal(Object.hasOwn(opts, "tabbingIdentifier"), false);
  }
});

test("MAC-15: async preference reader handles valid, malformed, and missing settings files without sync I/O", async () => {
  assert.equal(
    await readNativeWindowTabbingPreference({
      settingsPath: "/virtual/setting.json",
      readTextFile: async () => JSON.stringify({ nativeWindowTabbing: true }),
    }),
    true,
  );
  assert.equal(
    await readNativeWindowTabbingPreference({
      settingsPath: "/virtual/setting.json",
      readTextFile: async () => JSON.stringify({ nativeWindowTabbing: false }),
    }),
    false,
  );
  assert.equal(
    await readNativeWindowTabbingPreference({
      settingsPath: "/virtual/setting.json",
      readTextFile: async () => "{not-json",
    }),
    false,
  );
  assert.equal(
    await readNativeWindowTabbingPreference({
      settingsPath: "/virtual/missing.json",
      readTextFile: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    }),
    false,
  );
});

test(
  "MAC-15: createBrowserWindow wires tabbingIdentifier strictly for opted-in macOS main windows",
  { skip: process.platform !== "darwin" && "macOS BrowserWindow tabbingIdentifier" },
  async () => {
    const { createBrowserWindow } = await import(
      "../packages/desktop/src/main/desktopWindowChrome.ts"
    );
    const silent = { warn: () => undefined };
    const previousEnv = process.env[MACOS_NATIVE_WINDOW_TABBING_ENV];
    delete process.env[MACOS_NATIVE_WINDOW_TABBING_ENV];
    capturedWindowOptions.length = 0;

    try {
      // Default main window: off, no tabbingIdentifier property.
      createBrowserWindow({ iconPath: "/icon.png", preloadPath: "/preload.cjs", logger: silent });
      assert.equal(Object.hasOwn(capturedWindowOptions.at(-1)!, "tabbingIdentifier"), false);

      // Opted-in main window via preference option.
      createBrowserWindow({
        iconPath: "/icon.png",
        preloadPath: "/preload.cjs",
        logger: silent,
        nativeWindowTabbing: true,
      });
      assert.equal(capturedWindowOptions.at(-1)!.tabbingIdentifier, MACOS_MAIN_WINDOW_TABBING_IDENTIFIER);

      // Task window ALWAYS omits tabbingIdentifier even when nativeWindowTabbing + env are both on.
      process.env[MACOS_NATIVE_WINDOW_TABBING_ENV] = "1";
      createBrowserWindow({
        iconPath: "/icon.png",
        preloadPath: "/preload.cjs",
        logger: silent,
        bootstrap: { windowRole: "task", restoreSession: false },
        nativeWindowTabbing: true,
      });
      assert.equal(Object.hasOwn(capturedWindowOptions.at(-1)!, "tabbingIdentifier"), false);

      // Main window inherits ORVLET_MAC_NATIVE_WINDOW_TABBING=1 override.
      createBrowserWindow({
        iconPath: "/icon.png",
        preloadPath: "/preload.cjs",
        logger: silent,
      });
      assert.equal(capturedWindowOptions.at(-1)!.tabbingIdentifier, MACOS_MAIN_WINDOW_TABBING_IDENTIFIER);

      // Explicit auxiliary windowKinds omit tabbingIdentifier even with env override.
      for (const windowKind of NON_TABBABLE_DESKTOP_WINDOW_KINDS) {
        createBrowserWindow({
          iconPath: "/icon.png",
          preloadPath: "/preload.cjs",
          logger: silent,
          windowKind,
          nativeWindowTabbing: true,
        });
        assert.equal(Object.hasOwn(capturedWindowOptions.at(-1)!, "tabbingIdentifier"), false);
      }
    } finally {
      if (previousEnv === undefined) delete process.env[MACOS_NATIVE_WINDOW_TABBING_ENV];
      else process.env[MACOS_NATIVE_WINDOW_TABBING_ENV] = previousEnv;
    }
  },
);

test("MAC-15: registerNativeWindowTabbingHandler spawns independent main windows on new-window-for-tab and never binds Cmd+T", () => {
  const listeners = new Set<(...args: unknown[]) => void>();
  const fakeApp = {
    on(_event: "new-window-for-tab", listener: (...args: unknown[]) => void) {
      listeners.add(listener);
    },
    off(_event: "new-window-for-tab", listener: (...args: unknown[]) => void) {
      listeners.delete(listener);
    },
  };

  // Non-darwin registers nothing.
  const nonMac = registerNativeWindowTabbingHandler({
    app: fakeApp,
    isEnabled: () => true,
    resolveSourceWindow: () => null,
    getWorkAreaForBounds: () => WORK_AREA,
    createMainWindow: () => undefined,
    platform: "linux",
  });
  assert.equal(listeners.size, 0);
  nonMac.dispose();

  // macOS handler lifecycle.
  let enabled = false;
  let quitting = false;
  let locked = false;
  const attached: NativeTabbingWindowLike[] = [];
  const spawned: Array<{
    restoreSession: false;
    mainWindowKey: string;
    placement: Rectangle & { maximized: boolean };
  }> = [];

  const sourceWindow: NativeTabbingWindowLike = {
    isDestroyed: () => false,
    isMinimized: () => false,
    isFullScreen: () => false,
    getNormalBounds: () => ({ x: 120, y: 80, width: 1100, height: 760 }),
    tabbingIdentifier: MACOS_MAIN_WINDOW_TABBING_IDENTIFIER,
    addTabbedWindow(child) {
      attached.push(child);
    },
  };

  const keys = [KEY_A, KEY_B];
  const createdWindows: NativeTabbingWindowLike[] = [];
  const registration = registerNativeWindowTabbingHandler({
    app: fakeApp,
    isEnabled: () => enabled,
    isQuitting: () => quitting,
    isAppLocked: () => locked,
    resolveSourceWindow: () => sourceWindow,
    getWorkAreaForBounds: () => WORK_AREA,
    getAllWorkAreas: () => [WORK_AREA],
    createWindowKey: () => keys.shift() ?? KEY_C,
    createMainWindow(request) {
      spawned.push({
        restoreSession: request.restoreSession,
        mainWindowKey: request.mainWindowKey,
        placement: request.placement,
      });
      const child: NativeTabbingWindowLike = {
        isDestroyed: () => false,
        getNormalBounds: () => request.placement,
        tabbingIdentifier: MACOS_MAIN_WINDOW_TABBING_IDENTIFIER,
      };
      createdWindows.push(child);
      return child;
    },
    platform: "darwin",
  });

  const emitNewWindowForTab = () => {
    for (const listener of [...listeners]) listener();
  };

  // Ignored while opt-in is disabled.
  emitNewWindowForTab();
  assert.equal(spawned.length, 0);

  // Ignored while quitting or app-locked.
  enabled = true;
  quitting = true;
  emitNewWindowForTab();
  assert.equal(spawned.length, 0);
  quitting = false;
  locked = true;
  emitNewWindowForTab();
  assert.equal(spawned.length, 0);
  locked = false;

  // Enabled: spawns independent main window with exact clamped source frame (zero cascade jump) and merges tab.
  emitNewWindowForTab();
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0], {
    restoreSession: false,
    mainWindowKey: KEY_A,
    placement: { x: 120, y: 80, width: 1100, height: 760, maximized: false },
  });
  assert.equal(attached.length, 1);
  assert.equal(attached[0], createdWindows[0]);

  // Dispose removes listener cleanly and is idempotent.
  registration.dispose();
  registration.dispose();
  assert.equal(listeners.size, 0);
  emitNewWindowForTab();
  assert.equal(spawned.length, 1);

  // Verify desktopApplicationMenu keeps Cmd+T strictly unbound from New Window (owned by workbench tab bar).
  const appMenuSource = readFileSync(
    resolve(import.meta.dirname, "../packages/desktop/src/main/desktopApplicationMenu.ts"),
    "utf8",
  );
  assert.equal(appMenuSource.includes("CmdOrCtrl+T"), false, "application menu must not hijack Cmd+T");
  assert.equal(appMenuSource.includes("Command+T"), false, "application menu must not hijack Command+T");
});

test("MAC-15: resolveTabbedWindowPlacement clamps source bounds and falls back cleanly", () => {
  // Normal source inside display keeps exact frame (no 28px jump).
  assert.deepEqual(
    resolveTabbedWindowPlacement({ x: 100, y: 60, width: 1000, height: 700 }, WORK_AREA),
    { x: 100, y: 60, width: 1000, height: 700, maximized: false },
  );

  // Partially off-screen source is clamped cleanly inside the work area.
  const clamped = resolveTabbedWindowPlacement({ x: 1200, y: 700, width: 1000, height: 700 }, WORK_AREA);
  assert.equal(clamped.x + clamped.width <= WORK_AREA.x + WORK_AREA.width, true);
  assert.equal(clamped.y + clamped.height <= WORK_AREA.y + WORK_AREA.height, true);

  // Absent or degenerate source falls back to centered/persisted placement.
  const fallback = resolveTabbedWindowPlacement(
    null,
    WORK_AREA,
    { width: 960, height: 720, maximized: false },
    [WORK_AREA],
  );
  assert.deepEqual(fallback, { x: 240, y: 103, width: 960, height: 720, maximized: false });
});

test("MAC-15: desktopMainWindows preserves multi-window records across tab merge, detach, independent close, transient zero bounds and quit", async () => {
  const writes: MainWindowDescriptor[][] = [];
  let quitting = false;
  const tracker = createMainWindowTracker({
    initial: [],
    persist: async (descriptors) => {
      writes.push(descriptors);
    },
    isQuitting: () => quitting,
    debounceMs: 25,
  });

  // Two independent main windows opened and then merged into the same native tab frame.
  const winA = fakeTrackedWindow({ x: 100, y: 80, width: 1100, height: 760 });
  const winB = fakeTrackedWindow({ x: 128, y: 108, width: 1100, height: 760 });
  const winC = fakeTrackedWindow({ x: 156, y: 136, width: 1100, height: 760 });
  tracker.track(winA, KEY_A);
  tracker.track(winB, KEY_B);
  tracker.track(winC, KEY_C);
  await tracker.flush();
  assert.deepEqual(
    tracker.descriptors().map((entry) => entry.windowKey),
    [KEY_A, KEY_B, KEY_C],
  );

  // Merge B and C onto A's frame; macOS emits `moved`/`resized` on completion.
  winB.bounds = { x: 100, y: 80, width: 1100, height: 760 };
  winB.emit("moved");
  winC.bounds = { x: 100, y: 80, width: 1100, height: 760 };
  winC.emit("resized");
  await tracker.flush();
  assert.deepEqual(
    tracker.descriptors().map((entry) => [entry.windowKey, entry.bounds.x, entry.bounds.y]),
    [
      [KEY_A, 100, 80],
      [KEY_B, 100, 80],
      [KEY_C, 100, 80],
    ],
    "in-place update preserves stable tab/window order across merge",
  );

  // Transient degenerate bounds during tab transition do not corrupt stored bounds.
  winA.bounds = { x: 0, y: 0, width: 0, height: 0 };
  winA.emit("resized");
  await tracker.flush();
  assert.deepEqual(tracker.descriptors()[0]?.bounds, { x: 100, y: 80, width: 1100, height: 760 });
  winA.bounds = { x: 100, y: 80, width: 1100, height: 760 };

  // Detach B to its own standalone position (via debounced move), flushed cleanly before quit.
  winB.bounds = { x: 320, y: 140, width: 1020, height: 740 };
  winB.emit("move");
  await tracker.flush();
  assert.deepEqual(
    tracker.descriptors().find((entry) => entry.windowKey === KEY_B)?.bounds,
    { x: 320, y: 140, width: 1020, height: 740 },
    "flush commits pending debounced detach move immediately",
  );

  // Independent close of tab C removes ONLY C; A (still merged) and B (detached) stay intact.
  winC.destroy();
  winC.emit("closed");
  await tracker.flush();
  assert.deepEqual(
    tracker.descriptors().map((entry) => entry.windowKey),
    [KEY_A, KEY_B],
  );

  // Approved quit keeps both remaining windows without erasing records.
  quitting = true;
  const writesBeforeQuitClose = writes.length;
  winA.destroy();
  winA.emit("closed");
  winB.destroy();
  winB.emit("closed");
  await tracker.flush();
  assert.equal(writes.length, writesBeforeQuitClose);
  assert.deepEqual(
    tracker.descriptors().map((entry) => entry.windowKey),
    [KEY_A, KEY_B],
  );
});

test("MAC-15: restoring previously merged tabbed windows separates identical bounds only when requested", () => {
  const mergedDescriptors: MainWindowDescriptor[] = [
    { windowKey: KEY_A, bounds: { x: 100, y: 80, width: 1000, height: 700 }, maximized: false },
    { windowKey: KEY_B, bounds: { x: 100, y: 80, width: 1000, height: 700 }, maximized: false },
    { windowKey: KEY_C, bounds: { x: 100, y: 80, width: 1000, height: 700 }, maximized: false },
  ];

  // Default (native tabbing enabled or 3-arg backwards-compatible call): preserves exact clamped bounds.
  const exact = resolveRestoredMainWindowPlacements(mergedDescriptors, [WORK_AREA], WORK_AREA);
  assert.deepEqual(
    exact.map((item) => [item.placement.x, item.placement.y]),
    [
      [100, 80],
      [100, 80],
      [100, 80],
    ],
  );

  // With native tabbing turned off (`separateIdenticalBounds: true`): cascades duplicates cleanly.
  const separated = resolveRestoredMainWindowPlacements(mergedDescriptors, [WORK_AREA], WORK_AREA, {
    separateIdenticalBounds: true,
  });
  assert.deepEqual(
    separated.map((item) => [item.placement.x, item.placement.y]),
    [
      [100, 80],
      [128, 108],
      [156, 136],
    ],
  );

  // Direct pure helper preserves maximized entries untouched.
  const withMax = separateIdenticalWindowPlacements(
    [
      { windowKey: KEY_A, placement: { x: 0, y: 25, width: 1440, height: 875, maximized: true } },
      { windowKey: KEY_B, placement: { x: 0, y: 25, width: 1440, height: 875, maximized: true } },
    ],
    [WORK_AREA],
    WORK_AREA,
  );
  assert.equal(withMax[0]!.placement.maximized, true);
  assert.equal(withMax[1]!.placement.maximized, true);
});
