// CPU-only tests for Wave 2 row #3318 (Desktop Main & Host):
// - Renderer crash recovery dialog, filtering, multi-window Reload vs Restart, deduplication,
//   stale-response suppression, and non-blocking relaunch + exit(0) (desktopCrashRecovery.ts)
// - Parallel Host shutdown for remote-registry-dispose & service-dispose (hostShutdownPhases.ts)
// - Plugin / MCP-App first-frame data-theme anti-flash injection (mcpAppHostPage.ts, artifactProtocolHandler.ts)
// - Embedded browser OOPIF keyboard routing via withFocusedFrameSession (browserCommandInput.ts)
// - Side-pane popout did-navigate stability fix (desktopWindowChrome.ts)
//
// Run:
//   node --import tsx --experimental-test-module-mocks --test packages/desktop/test/desktopCrashParallelShutdownAndBrowser.row3318.test.ts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import {
  buildCrashRecoveryDialogPlan,
  CRASH_RECOVERY_DIALOG_OPTIONS,
  createRendererCrashRecoveryController,
  MULTI_WINDOW_CRASH_RECOVERY_DIALOG_OPTIONS,
  shouldOfferRendererCrashRecovery,
  type CrashRecoveryDialogOptions,
  type CrashRecoveryWindowLike,
} from "../src/main/desktopCrashRecovery.js";
import { runHostShutdownPhasesParallel } from "../src/host/hostShutdownPhases.js";
import { ArtifactMountStore } from "../src/main/artifacts/artifactMountStore.js";
import { createArtifactProtocolHandler } from "../src/main/artifacts/artifactProtocolHandler.js";
import { injectInitialThemeOnHtml } from "../src/main/artifacts/mcpAppHostPage.js";
import { dispatchKey, dispatchKeyPress } from "../src/main/browserView/browserCommandInput.js";
import type { ControlledView } from "../src/main/browserView/browserCommandTypes.js";
import { SIDE_PANE_POPOUT_WINDOW_NAME_PREFIX } from "../src/main/sidePanePopoutWindowPolicy.row1390.js";

const openedExternalUrls: string[] = [];

mock.module("electron", {
  namedExports: {
    app: { isPackaged: false, getPath: () => tmpdir(), on: () => {} },
    BrowserWindow: class {},
    clipboard: { writeText: () => {} },
    Menu: { buildFromTemplate: () => ({ popup: () => {} }), getApplicationMenu: () => null, setApplicationMenu: () => {} },
    nativeTheme: { shouldUseDarkColors: false },
    screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) },
    shell: {
      openExternal: async (url: string) => {
        openedExternalUrls.push(url);
      },
    },
    session: { fromPartition: () => ({}) },
    dialog: { showMessageBox: async () => ({ response: 2 }) },
    crashReporter: { start: () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} },
    webContents: { fromId: () => undefined },
    net: { request: () => ({}) },
    utilityProcess: { fork: () => ({}) },
    safeStorage: { isEncryptionAvailable: () => false },
    MessageChannelMain: class {
      port1 = {};
      port2 = {};
    },
    MessagePortMain: class {},
    Notification: class {},
    MenuItem: class {},
    Tray: class {},
    globalShortcut: { register: () => false, unregister: () => {}, unregisterAll: () => {} },
    powerMonitor: { on: () => {}, off: () => {} },
    powerSaveBlocker: { start: () => 0, stop: () => {} },
    protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
    systemPreferences: {},
    desktopCapturer: {},
    nativeImage: { createEmpty: () => ({}) },
    contentTracing: {},
  },
});

const { restrictAppWindowNavigation } = await import("../src/main/desktopWindowChrome.js");

// ============================================================================
// 1. Renderer crash recovery dialog & emergency restart (#3318)
// ============================================================================

function makeFakeWindow(overrides?: Partial<{ id: number; destroyed: boolean; minimized: boolean; crashed: boolean }>) {
  const state = {
    id: overrides?.id ?? 1,
    destroyed: overrides?.destroyed ?? false,
    minimized: overrides?.minimized ?? false,
    crashed: overrides?.crashed ?? true,
    restored: 0,
    shown: 0,
    reloaded: 0,
  };
  const win: CrashRecoveryWindowLike = {
    id: state.id,
    isDestroyed: () => state.destroyed,
    isMinimized: () => state.minimized,
    restore: () => {
      state.minimized = false;
      state.restored += 1;
    },
    show: () => {
      state.shown += 1;
    },
    webContents: {
      isCrashed: () => state.crashed,
      reload: () => {
        state.crashed = false;
        state.reloaded += 1;
      },
    },
  };
  return { win, state };
}

test("row 3318: shouldOfferRendererCrashRecovery filters normal exits, exitCode 0 kills, auxiliary windows, and shutdown", () => {
  assert.equal(
    shouldOfferRendererCrashRecovery(
      { reason: "clean-exit", exitCode: 0 },
      { isMainWindow: true, isDestroyed: false, isQuitting: false },
    ),
    false,
  );
  assert.equal(
    shouldOfferRendererCrashRecovery(
      { reason: "killed", exitCode: 0 },
      { isMainWindow: true, isDestroyed: false, isQuitting: false },
    ),
    false,
  );
  // Non-zero killed (e.g. forcefullyCrashRenderer on macOS reporting killed/2) IS eligible.
  assert.equal(
    shouldOfferRendererCrashRecovery(
      { reason: "killed", exitCode: 2 },
      { isMainWindow: true, isDestroyed: false, isQuitting: false },
    ),
    true,
  );
  assert.equal(
    shouldOfferRendererCrashRecovery(
      { reason: "crashed", exitCode: 11 },
      { isMainWindow: true, isDestroyed: false, isQuitting: false },
    ),
    true,
  );
  assert.equal(
    shouldOfferRendererCrashRecovery(
      { reason: "oom", exitCode: 1 },
      { isMainWindow: true, isDestroyed: false, isQuitting: false },
    ),
    true,
  );
  // Auxiliary windows, destroyed windows, and shutdown-in-progress never show the dialog.
  assert.equal(
    shouldOfferRendererCrashRecovery(
      { reason: "crashed", exitCode: 1 },
      { isMainWindow: false, isDestroyed: false, isQuitting: false },
    ),
    false,
  );
  assert.equal(
    shouldOfferRendererCrashRecovery(
      { reason: "crashed", exitCode: 1 },
      { isMainWindow: true, isDestroyed: true, isQuitting: false },
    ),
    false,
  );
  assert.equal(
    shouldOfferRendererCrashRecovery(
      { reason: "crashed", exitCode: 1 },
      { isMainWindow: true, isDestroyed: false, isQuitting: true },
    ),
    false,
  );
});

test("row 3318: multi-window-aware crash recovery promotes Reload Window when sibling windows are healthy, deduplicates, and suppresses stale responses", async () => {
  const logger = { info: () => {}, error: () => {} };
  const calls: string[] = [];
  const seenOptions: CrashRecoveryDialogOptions[] = [];
  let resolveDialog!: (value: { response: number }) => void;
  let dialogCalls = 0;

  // Verify dialog plan ordering directly for multi-window vs single-window states.
  const multiPlan = buildCrashRecoveryDialogPlan({ hasHealthySiblingMainWindow: true });
  assert.deepEqual(multiPlan.options.buttons, ["Reload Window", "Restart Orvlet", "Dismiss"]);
  assert.equal(multiPlan.options.defaultId, 0);
  assert.deepEqual(multiPlan.actions, ["reload", "restart", "dismiss"]);
  const singlePlan = buildCrashRecoveryDialogPlan({ hasHealthySiblingMainWindow: false });
  assert.deepEqual(singlePlan.options.buttons, ["Restart Orvlet", "Reload Window", "Dismiss"]);
  assert.equal(singlePlan.options.defaultId, 0);
  assert.deepEqual(singlePlan.actions, ["restart", "reload", "dismiss"]);

  const controller = createRendererCrashRecoveryController({
    flushLogs: () => calls.push("flush"),
    relaunch: () => calls.push("relaunch"),
    exit: (code) => calls.push(`exit:${code}`),
    showMessageBox: async (_win, options) => {
      dialogCalls += 1;
      seenOptions.push(options);
      assert.equal(options.title, "Orvlet");
      return new Promise((resolve) => {
        resolveDialog = resolve;
      });
    },
  });

  const first = makeFakeWindow({ id: 1, minimized: true, crashed: true });
  const second = makeFakeWindow({ id: 2, crashed: true });

  // When a healthy sibling window is open, Reload Window is promoted to default button 0 and
  // concurrent crashes across windows deduplicate to ONE dialog.
  const firstPrompt = controller.handleRenderProcessGone({
    window: first.win,
    details: { reason: "crashed", exitCode: 11 },
    isMainWindow: true,
    isQuitting: () => false,
    hasHealthySiblingMainWindow: () => true,
    logger,
  });
  const secondPrompt = controller.handleRenderProcessGone({
    window: second.win,
    details: { reason: "oom", exitCode: 1 },
    isMainWindow: true,
    isQuitting: () => false,
    hasHealthySiblingMainWindow: () => true,
    logger,
  });
  assert.equal(dialogCalls, 1);
  assert.deepEqual(seenOptions[0]?.buttons, MULTI_WINDOW_CRASH_RECOVERY_DIALOG_OPTIONS.buttons);
  assert.equal(first.state.restored, 1, "minimized crashed window should be restored before dialog");
  assert.equal(first.state.shown, 1);

  // User accepts default button 0 ("Reload Window") -> reloads only crashed window without touching siblings or restarting app.
  resolveDialog({ response: 0 });
  await Promise.all([firstPrompt, secondPrompt]);
  assert.equal(first.state.reloaded, 1);
  assert.equal(second.state.reloaded, 0);
  assert.deepEqual(calls, []);

  // Stale response check: window recovers while dialog is awaiting input -> response ignored.
  const stale = makeFakeWindow({ id: 3, crashed: true });
  const stalePrompt = controller.showRendererCrashDialog({
    window: stale.win,
    isQuitting: () => false,
    hasHealthySiblingMainWindow: () => false,
    logger,
  });
  assert.equal(dialogCalls, 2);
  assert.deepEqual(seenOptions[1]?.buttons, CRASH_RECOVERY_DIALOG_OPTIONS.buttons);
  stale.state.crashed = false;
  resolveDialog({ response: 0 });
  await stalePrompt;
  assert.deepEqual(calls, [], "stale restart click after recovery must be ignored");

  // Single-window state: user accepts default button 0 ("Restart Orvlet") -> flush -> relaunch -> exit(0), deduplicated.
  const restartWin = makeFakeWindow({ id: 4, crashed: true });
  const restartPrompt = controller.showRendererCrashDialog({
    window: restartWin.win,
    isQuitting: () => false,
    hasHealthySiblingMainWindow: () => false,
    logger,
  });
  assert.equal(dialogCalls, 3);
  resolveDialog({ response: 0 });
  await restartPrompt;
  assert.deepEqual(calls, ["flush", "relaunch", "exit:0"]);

  // Repeated restartAppAfterCrash is a no-op once restart has been requested.
  controller.restartAppAfterCrash(logger);
  assert.deepEqual(calls, ["flush", "relaunch", "exit:0"]);
});

// ============================================================================
// 2. Parallel Host shutdown (#3318)
// ============================================================================

test("row 3318: runHostShutdownPhasesParallel runs remote-registry-dispose and service-dispose concurrently", async () => {
  const events: string[] = [];
  const startedAt = Date.now();
  let serviceFinishedAt = 0;

  const result = await runHostShutdownPhasesParallel(
    [
      [
        {
          name: "remote-registry-dispose",
          run: () =>
            new Promise<void>(() => {
              events.push("remote:start");
              // Simulates a hung SSH/Docker disconnect that never resolves before timeout.
            }),
          timeoutMs: 120,
        },
      ],
      [
        {
          name: "service-dispose",
          run: async () => {
            events.push("service:start");
            await new Promise((resolve) => setTimeout(resolve, 15));
            serviceFinishedAt = Date.now();
            events.push("service:done");
          },
          timeoutMs: 1_000,
        },
      ],
    ],
    {
      phaseTimeoutMs: 500,
      log: () => {},
    },
  );

  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.timedOutPhases, ["remote-registry-dispose"]);
  assert.deepEqual(result.failedPhases, []);
  assert.deepEqual(events, ["remote:start", "service:start", "service:done"]);
  assert.ok(
    serviceFinishedAt - startedAt < 100,
    `expected local service-dispose to finish before remote timeout (elapsed=${serviceFinishedAt - startedAt}ms)`,
  );

  // Both lanes succeed cleanly -> exitCode 0.
  const okResult = await runHostShutdownPhasesParallel(
    [
      [{ name: "remote-registry-dispose", run: async () => {}, timeoutMs: 100 }],
      [{ name: "service-dispose", run: async () => {}, timeoutMs: 100 }],
    ],
    { phaseTimeoutMs: 100, log: () => {} },
  );
  assert.deepEqual(okResult, { exitCode: 0, failedPhases: [], timedOutPhases: [] });
});

// ============================================================================
// 3. Plugin / MCP-App first-frame data-theme anti-flash (#3318)
// ============================================================================

test("row 3318: injectInitialThemeOnHtml injects data-theme and color-scheme safely in linear time without mutating existing attributes or CSP hashes", () => {
  assert.equal(
    injectInitialThemeOnHtml("<!doctype html>\n<!-- header -->\n<html lang=\"en\"><body></body></html>", "dark"),
    "<!doctype html>\n<!-- header -->\n<html data-theme=\"dark\" style=\"color-scheme: dark\" lang=\"en\"><body></body></html>",
  );
  // UTF-8 BOM + quoted '>' inside attribute: existing attributes remain untouched.
  assert.equal(
    injectInitialThemeOnHtml('\ufeff<!DOCTYPE html><html title="a>b"><body></body></html>', "light"),
    '\ufeff<!DOCTYPE html><html data-theme="light" style="color-scheme: light" title="a>b"><body></body></html>',
  );
  // Existing `style` attribute on <html> is NEVER mutated; falls back to `<meta name="color-scheme">` in <head>.
  const withStyle =
    '<!doctype html><html lang="en" style="font-size: 16px"><head><title>App</title></head><body></body></html>';
  assert.equal(
    injectInitialThemeOnHtml(withStyle, "dark"),
    '<!doctype html><html data-theme="dark" lang="en" style="font-size: 16px"><head><meta name="color-scheme" content="dark"><title>App</title></head><body></body></html>',
  );
  // Strict CSP with style-src hash/nonce avoids adding inline `style` on <html> and keeps CSP intact.
  const withStrictCsp =
    '<!doctype html><html lang="en"><head><meta http-equiv="Content-Security-Policy" content="style-src \'sha256-xyz\'"><style>body{margin:0}</style></head><body></body></html>';
  const strictCspOut = injectInitialThemeOnHtml(withStrictCsp, "dark");
  assert.ok(strictCspOut.includes('<html data-theme="dark" lang="en">'), strictCspOut);
  assert.ok(strictCspOut.includes('<meta name="color-scheme" content="dark">'), strictCspOut);
  assert.ok(strictCspOut.includes("<style>body{margin:0}</style>"), strictCspOut);
  assert.ok(!strictCspOut.includes('style="color-scheme:'), strictCspOut);

  // Existing data-theme (including without preceding space) is preserved unchanged.
  const withExisting = '<html class="x"data-theme="custom"><body></body></html>';
  assert.equal(injectInitialThemeOnHtml(withExisting, "dark"), withExisting);
  // Fragment without leading <html> tag (even if <html appears inside a script string) stays untouched.
  const fragment = '<!doctype html><script>const s = "<html>";</script><p>hi</p>';
  assert.equal(injectInitialThemeOnHtml(fragment, "dark"), fragment);
  // Bare <html> receives both data-theme and color-scheme.
  const injected = injectInitialThemeOnHtml("<html><body></body></html>", "dark");
  assert.equal(injected, '<html data-theme="dark" style="color-scheme: dark"><body></body></html>');

  // Anti-ReDoS: 120 leading comments with no <html> tag must finish linearly in a few ms.
  const adversarial = `${"<!-- comment -->\n".repeat(120)}<div>no root html</div>`;
  const t0 = performance.now();
  assert.equal(injectInitialThemeOnHtml(adversarial, "dark"), adversarial);
  assert.ok(performance.now() - t0 < 50, "leading comment scan must remain linear-time");
});

test("row 3318: artifactProtocolHandler injects dynamic data-theme and color-scheme on mcp-app HTML before handshake", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-artifact-theme-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ArtifactMountStore(join(root, "mounts"));
  await store.reset();

  const mounted = await store.mountMcpApp({
    workspaceKey: "/work",
    serverName: "plugin:demo@local",
    resourceUri: "ui://orvlet-plugin/demo/panel/main",
    html: '<!doctype html><html lang="en"><head><title>Panel</title></head><body>ok</body></html>',
  });

  let currentTheme: "dark" | "light" = "dark";
  const handler = createArtifactProtocolHandler(store, {
    resolveInitialTheme: () => currentTheme,
  });

  const appUrl = mounted.url.replace("index.html", "app.html");
  const darkRes = await handler({ url: appUrl });
  assert.equal(darkRes.status, 200);
  const darkBody = await darkRes.text();
  assert.match(darkBody, /<html data-theme="dark" style="color-scheme: dark" lang="en">/u);

  // Switching theme dynamically reflects on the next load without remounting.
  currentTheme = "light";
  const lightRes = await handler({ url: appUrl });
  assert.match(await lightRes.text(), /<html data-theme="light" style="color-scheme: light" lang="en">/u);

  // Host page (index.html, mode === "mcp-host") and HEAD requests remain untouched.
  const hostRes = await handler({ url: mounted.url });
  assert.doesNotMatch(await hostRes.text(), /data-theme=/u);
  const headRes = await handler({ url: appUrl, method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), "");
});

// ============================================================================
// 4. Embedded browser OOPIF keyboard routing (#3318)
// ============================================================================

test("row 3318: dispatchKeyPress and dispatchKey route Input.dispatchKeyEvent to focused OOPIF session and always detach", async () => {
  const cdpCalls: Array<{ method: string; params: unknown; sessionId?: string }> = [];
  const view: ControlledView = {
    webContents: {} as never,
    cdp: {
      send: async (method: string, params?: unknown, sessionId?: string) => {
        cdpCalls.push({ method, params, sessionId });
        if (method === "Runtime.evaluate" && sessionId === undefined) {
          return { result: { objectId: "obj-iframe-1" } };
        }
        if (method === "Runtime.evaluate" && sessionId === "oopif-session-42") {
          return { result: { value: null } };
        }
        if (method === "DOM.describeNode") {
          return { node: { frameId: "frame-oopif-42" } };
        }
        if (method === "Target.attachToTarget") {
          return { sessionId: "oopif-session-42" };
        }
        return {};
      },
    },
  };

  await dispatchKeyPress(view, ["Control", "a"]);

  const keyEvents = cdpCalls.filter((call) => call.method === "Input.dispatchKeyEvent");
  assert.equal(keyEvents.length, 4);
  assert.ok(
    keyEvents.every((call) => call.sessionId === "oopif-session-42"),
    "all keyDown/keyUp events must route to the attached OOPIF sessionId",
  );
  const detachCalls = cdpCalls.filter((call) => call.method === "Target.detachFromTarget");
  assert.equal(detachCalls.length, 1);
  assert.deepEqual(detachCalls[0]?.params, { sessionId: "oopif-session-42" });

  // Single dispatchKey without explicit sessionId also routes to focused OOPIF and detaches.
  cdpCalls.length = 0;
  await dispatchKey(view, "Enter");
  const enterEvents = cdpCalls.filter((call) => call.method === "Input.dispatchKeyEvent");
  assert.equal(enterEvents.length, 2);
  assert.ok(enterEvents.every((call) => call.sessionId === "oopif-session-42"));
  assert.equal(cdpCalls.filter((call) => call.method === "Target.detachFromTarget").length, 1);

  // Explicit sessionId skips Runtime.evaluate and targets the given session directly.
  cdpCalls.length = 0;
  await dispatchKey(view, "Tab", 0, "explicit-session-7");
  assert.equal(cdpCalls.some((call) => call.method === "Runtime.evaluate"), false);
  assert.deepEqual(
    cdpCalls.map((call) => [call.method, (call.params as { type: string }).type, call.sessionId]),
    [
      ["Input.dispatchKeyEvent", "keyDown", "explicit-session-7"],
      ["Input.dispatchKeyEvent", "keyUp", "explicit-session-7"],
    ],
  );

  // Even when Input.dispatchKeyEvent throws, Target.detachFromTarget still runs in finally.
  const detachOnError: string[] = [];
  const failingView: ControlledView = {
    webContents: {} as never,
    cdp: {
      send: async (method: string, params?: unknown, sessionId?: string) => {
        if (method === "Runtime.evaluate" && sessionId === undefined) {
          return { result: { objectId: "obj-iframe-err" } };
        }
        if (method === "Runtime.evaluate" && sessionId === "oopif-err") {
          return { result: { value: null } };
        }
        if (method === "DOM.describeNode") return { node: { frameId: "frame-err" } };
        if (method === "Target.attachToTarget") return { sessionId: "oopif-err" };
        if (method === "Input.dispatchKeyEvent") throw new Error("cdp key dispatch failed");
        if (method === "Target.detachFromTarget") {
          detachOnError.push((params as { sessionId: string }).sessionId);
        }
        return {};
      },
    },
  };
  await assert.rejects(() => dispatchKey(failingView, "Escape"), /cdp key dispatch failed/u);
  assert.deepEqual(detachOnError, ["oopif-err"]);
});

// ============================================================================
// 5. Popout did-navigate fix (#3318)
// ============================================================================

test("row 3318: side-pane popout closes only on committed did-navigate, never on blocked will-navigate / did-start-navigation", () => {
  openedExternalUrls.length = 0;
  const owner = new EventEmitter() as EventEmitter & {
    getURL: () => string;
    setWindowOpenHandler: (fn: unknown) => void;
  };
  owner.getURL = () => "file:///Applications/Orvlet.app/Contents/Resources/app/out/renderer/index.html";
  owner.setWindowOpenHandler = () => {};

  restrictAppWindowNavigation(owner as never, { warn: () => {} });

  let childClosed = 0;
  const childEvents = new EventEmitter();
  const childWebContents = new EventEmitter() as EventEmitter & {
    setWindowOpenHandler: (fn: unknown) => void;
  };
  let popup!: (details: { url: string; frameName: string }) => { action: string };
  childWebContents.setWindowOpenHandler = fn => { popup = fn as typeof popup; };
  const childWindow = Object.assign(childEvents, {
    isDestroyed: () => childClosed > 0,
    close: () => {
      childClosed += 1;
      childEvents.emit("closed");
    },
    webContents: childWebContents,
  });

  owner.emit("did-create-window", childWindow, {
    url: "about:blank",
    frameName: `${SIDE_PANE_POPOUT_WINDOW_NAME_PREFIX}2fc2eb59-95b4-4b27-9654-bb49b4d63e8e`,
  });

  let blockedGuest = false;
  childWebContents.emit("will-attach-webview", { preventDefault: () => { blockedGuest = true; } });
  assert.equal(blockedGuest, true, "a detached pane cannot attach a browser guest");

  // Blocked external link: will-navigate cancels and did-start-navigation must NOT close the popout.
  let prevented = false;
  owner.emit(
    "will-navigate",
    {
      preventDefault: () => {
        prevented = true;
      },
    },
    "https://example.com/docs",
  );
  assert.equal(prevented, true);
  assert.deepEqual(openedExternalUrls, ["https://example.com/docs"]);
  owner.emit("did-start-navigation", {}, "https://example.com/docs", false, true);
  assert.equal(childClosed, 0, "blocked link / did-start-navigation must not close side-pane popout");
  assert.equal(owner.listenerCount("did-start-navigation"), 0);
  assert.equal(owner.listenerCount("did-navigate"), 1);

  const noNavigation = (name: string, url: string, isMainFrame: boolean) => {
    let denied = false;
    childWebContents.emit(name, {
      isMainFrame, url, frame: { url: "blob:file:///00000000-0000-0000-0000-000000000001" },
      preventDefault: () => { denied = true; },
    }, url, false, isMainFrame);
    assert.equal(denied, true, name);
  };
  openedExternalUrls.length = 0;
  for (const url of ["file:///private/blocked", "data:text/plain,test", "javascript:void(0)",
    "ftp://example.invalid/blocked", "https://fixture@example.invalid/blocked"]) {
    noNavigation("will-frame-navigate", url, false);
    noNavigation("will-navigate", url, true);
    assert.equal(popup({ url, frameName: "" }).action, "deny");
  }
  assert.equal(popup({
    url: "about:blank", frameName: `${SIDE_PANE_POPOUT_WINDOW_NAME_PREFIX}2fc2eb59-95b4-4b27-9654-bb49b4d63e8e`,
  }).action, "deny");
  noNavigation("will-navigate", "about:blank", true);
  noNavigation("will-redirect", "https://example.com/redirect", true);
  assert.deepEqual(openedExternalUrls, []);
  noNavigation("will-frame-navigate", "https://example.com/frame", false);
  noNavigation("will-navigate", "https://example.com/top", true);
  assert.equal(popup({ url: "mailto:reader@example.com", frameName: "" }).action, "deny");
  assert.deepEqual(openedExternalUrls, ["https://example.com/frame", "https://example.com/top", "mailto:reader@example.com"]);
  assert.equal(childClosed, 0);

  // Committed main-frame navigation closes the popout and unregisters the did-navigate listener.
  owner.emit("did-navigate", {}, "file:///Applications/Orvlet.app/Contents/Resources/app/out/renderer/index.html");
  assert.equal(childClosed, 1);
  assert.equal(owner.listenerCount("did-navigate"), 0);

  // Subframe navigation: local PDF blob: is allowed, external links open externally without navigating,
  // and disallowed schemes are blocked without opening externally.
  openedExternalUrls.length = 0;
  let blobPrevented = false;
  owner.emit("will-frame-navigate", {
    isMainFrame: false,
    url: "blob:file:///00000000-0000-0000-0000-000000000001",
    frame: { url: "about:blank" },
    preventDefault: () => {
      blobPrevented = true;
    },
  });
  assert.equal(blobPrevented, false);
  assert.deepEqual(openedExternalUrls, []);

  let externalSubframePrevented = false;
  owner.emit("will-frame-navigate", {
    isMainFrame: false,
    url: "https://example.com/pdf-reference",
    frame: { url: "blob:file:///00000000-0000-0000-0000-000000000001" },
    preventDefault: () => {
      externalSubframePrevented = true;
    },
  });
  assert.equal(externalSubframePrevented, true);
  assert.deepEqual(openedExternalUrls, ["https://example.com/pdf-reference"]);

  let blockedSubframePrevented = false;
  owner.emit("will-frame-navigate", {
    isMainFrame: false,
    url: "file:///etc/passwd",
    frame: { url: "blob:file:///00000000-0000-0000-0000-000000000001" },
    preventDefault: () => {
      blockedSubframePrevented = true;
    },
  });
  assert.equal(blockedSubframePrevented, true);
  assert.deepEqual(openedExternalUrls, ["https://example.com/pdf-reference"]);
});
