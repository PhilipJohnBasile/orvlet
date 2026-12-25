// specs/browser-picture-in-picture.md. Run with:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test --experimental-test-module-mocks tests/browser-picture-in-picture-v153-row950.test.ts
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";
import { readFile } from "node:fs/promises";
import {
  createBrowserPictureInPictureController,
  type BrowserPictureInPictureSource,
} from "../packages/desktop/src/main/browserView/browserPictureInPicture.ts";
import {
  isAnyAttentionWindowFocused,
  isFloatingPreviewWindow,
  pickSenderlessCommandWindow,
  setFloatingPreviewWindowPredicate,
  withoutFloatingPreview,
} from "../packages/desktop/src/main/desktopMainWindowFocus.ts";

import { DEFAULT_AGENT_BROWSER_VIEWPORT, PlatformChannels, type BrowserViewScreenshotSurfacePreparePayload } from "../packages/shared/src/index.ts";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createDesktopBrowserScreenshotSurfaceCoordinator } from "../packages/desktop/src/main/browserView/browserScreenshotSurfaceCoordinatorWiring.ts";
import { DesktopBrowserScreenshotSurfaceCoordinator } from "../packages/desktop/src/main/browserView/browserScreenshotSurfaceCoordinator.ts";
const browserGuests = new Map<number, PictureInPictureFakeGuest>();
type GuestListener = (...args: unknown[]) => void;

class PictureInPictureFakeGuest {
  attached = false;
  destroyed = false;
  readonly listeners = new Map<string, GuestListener[]>();
  readonly hostWebContents = { getZoomFactor: () => 1 };
  readonly mainFrame = {} as never;
  readonly debugger = {
    isAttached: () => this.attached,
    attach: () => {
      this.attached = true;
    },
    detach: () => {
      this.attached = false;
    },
    sendCommand: async () => ({}),
    on: () => undefined,
    removeListener: () => undefined,
  };

  constructor(readonly id: number) {
    browserGuests.set(id, this);
  }
  getType() {
    return "webview";
  }
  isDestroyed() {
    return this.destroyed;
  }
  getZoomFactor() {
    return 1;
  }
  setZoomFactor() {}
  getURL() {
    return "https://example.test/";
  }
  getTitle() {
    return "Local page";
  }
  async capturePage(): Promise<{ toPNG(): Buffer }> {
    return { toPNG: () => Buffer.from("exact attached guest pixels") };
  }
  async executeJavaScript() {
    return { width: 1024, height: 768 };
  }
  once(event: string, listener: GuestListener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  on(event: string, listener: GuestListener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  removeListener(event: string, listener: GuestListener) {
    this.listeners.set(
      event,
      (this.listeners.get(event) ?? []).filter((candidate) => candidate !== listener),
    );
  }
  close() {
    this.destroyed = true;
  }
  stop() {}
  reload() {}
}

// Electron is the external boundary. Task notifications (Lifecycle 8) read the windows and show
// notifications through these stand-ins.
interface AttentionWindowStandIn {
  id: number;
  focused: boolean;
  isDestroyed(): boolean;
  isFocused(): boolean;
}
const attentionWindows: AttentionWindowStandIn[] = [];
const shownNotificationTitles: string[] = [];
class NotificationStandIn {
  static isSupported() {
    return true;
  }
  constructor(private readonly options: { title: string }) {}
  on() {
    return this;
  }
  once() {
    return this;
  }
  show() {
    shownNotificationTitles.push(this.options.title);
  }
}

mock.module("electron", {
  namedExports: {
    webContents: { fromId: (id: number) => browserGuests.get(id) },
    BrowserWindow: {
      getAllWindows: () => attentionWindows,
      fromWebContents: () => attentionWindows[0] ?? null,
    },
    Notification: NotificationStandIn,
    app: { dock: { bounce: () => 0 } },
  },
});

const { BrowserGuestManager } =
  await import("../packages/desktop/src/main/browserView/browserGuestManager.ts");

const firstSource: BrowserPictureInPictureSource = {
  tabId: "tab-one",
  windowId: 7,
  workspaceKey: "workspace-one",
  sessionId: "task-one",
  browserId: "browser-one",
  browserGeneration: 2,
  guestWebContentsId: 19,
  guestGeneration: 4,
};

function scopedRequest(source: BrowserPictureInPictureSource = firstSource) {
  return {
    tabId: source.tabId,
    windowId: source.windowId,
    workspaceKey: source.workspaceKey,
    ...(source.remoteSessionId ? { remoteSessionId: source.remoteSessionId } : {}),
    sessionId: source.sessionId,
  };
}

let nextFakeWindowId = 500;

function fakeWindow(options: BrowserWindowConstructorOptions) {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const executeScripts: string[] = [];
  const record = {
    options,
    destroyed: false,
    shownInactive: 0,
    topmost: false,
    maximizable: true,
    workspaces: false,
    contentProtected: false,
    loadUrl: "",
    executeScripts,
    emit(event: string, ...args: unknown[]) {
      listeners.get(event)?.(...args);
    },
    close() {
      record.destroyed = true;
      listeners.get("closed")?.();
    },
  };
  const win = {
    id: ++nextFakeWindowId,
    isDestroyed: () => record.destroyed,
    destroy() {
      if (record.destroyed) return;
      record.destroyed = true;
      listeners.get("closed")?.();
    },
    setAlwaysOnTop: (value: boolean) => (record.topmost = value),
    setMaximizable: (value: boolean) => (record.maximizable = value),
    setVisibleOnAllWorkspaces: () => (record.workspaces = true),
    setContentProtection: (value: boolean) => (record.contentProtected = value),
    showInactive: () => (record.shownInactive += 1),
    on: (event: string, listener: (...args: unknown[]) => void) => listeners.set(event, listener),
    loadURL: async (url: string) => {
      record.loadUrl = url;
    },
    webContents: {
      id: 900,
      setWindowOpenHandler: () => undefined,
      on: (event: string, listener: (...args: unknown[]) => void) => listeners.set(event, listener),
      executeJavaScript: async (script: string) => executeScripts.push(script),
    },
  } as unknown as BrowserWindow;
  return { record, win };
}

function harness(
  options: {
    captureFrame?: (
      source: BrowserPictureInPictureSource,
      frameCount: number,
      signal?: AbortSignal,
    ) => Promise<string | null> | string | null;
    workArea?: () => { x: number; y: number; width: number; height: number };
  } = {},
) {
  const created: ReturnType<typeof fakeWindow>[] = [];
  const activeSources = new Map<string, BrowserPictureInPictureSource>([
    [firstSource.tabId, firstSource],
  ]);
  const leased: string[] = [];
  const released: string[] = [];
  const focused: string[] = [];
  const requested: Array<{ tabId: string; windowId: number }> = [];
  let frames = 0;
  let leaseNumber = 0;
  const controller = createBrowserPictureInPictureController({
    resolveSource: (request) => {
      requested.push({ tabId: request.tabId, windowId: request.windowId });
      const source = activeSources.get(request.tabId);
      if (
        !source ||
        source.windowId !== request.windowId ||
        source.workspaceKey !== request.workspaceKey ||
        source.sessionId !== request.sessionId ||
        source.remoteSessionId !== request.remoteSessionId
      ) {
        return null;
      }
      return source;
    },
    isSourceCurrent: (source) => activeSources.get(source.tabId) === source,
    acquireResidency: (_source, leaseId) => {
      leased.push(leaseId);
      return true;
    },
    releaseResidency: (_source, leaseId) => released.push(leaseId),
    captureFrame: async (source, signal) => {
      frames += 1;
      if (options.captureFrame) return options.captureFrame(source, frames, signal);
      return Buffer.from(`frame-${frames}`).toString("base64");
    },
    resolveOwnerWindow: (windowId) =>
      windowId === 7 ? ({ isDestroyed: () => false } as BrowserWindow) : null,
    createWindow: (options) => {
      const createdWindow = fakeWindow(options);
      created.push(createdWindow);
      return createdWindow.win;
    },
    workArea: () => options.workArea?.() ?? { x: 0, y: 20, width: 1440, height: 900 },
    focusTask: (source) => focused.push(source.sessionId),
    createLeaseId: () => `lease-${++leaseNumber}`,
  });
  return {
    controller,
    created,
    activeSources,
    leased,
    released,
    focused,
    requested,
    get frames() {
      return frames;
    },
  };
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("opens one secure always-on-top read-only live preview for the exact attached guest", async () => {
  const state = harness();
  assert.equal(await state.controller.toggle(scopedRequest()), "opened");
  await wait(280);

  const opened = state.created[0]!;
  assert.equal(state.created.length, 1);
  assert.equal(opened.record.options.width, 440);
  assert.equal(opened.record.options.height, 284);
  assert.equal(opened.record.options.x, 976);
  assert.equal(opened.record.options.y, 612);
  // Standalone (specs/browser-picture-in-picture.md, Lifecycle 4): a child window would be hidden
  // while the owner window is minimized.
  assert.equal(opened.record.options.parent, undefined);
  assert.equal(opened.record.options.maximizable, false);
  assert.equal(opened.record.options.minimizable, false);
  assert.equal(opened.record.options.fullscreenable, false);
  assert.equal(opened.record.maximizable, false, "maximize is turned off after creation too");
  assert.equal(opened.record.options.skipTaskbar, true);
  assert.equal(opened.record.options.alwaysOnTop, true);
  assert.equal(opened.record.options.focusable, true);
  assert.equal(opened.record.options.webPreferences?.sandbox, true);
  assert.equal(opened.record.options.webPreferences?.nodeIntegration, false);
  assert.equal(opened.record.topmost, true);
  assert.equal(opened.record.workspaces, true);
  assert.equal(opened.record.contentProtected, true);
  assert.equal(opened.record.shownInactive, 1, "opening must leave focus in the current task");
  assert.match(opened.record.loadUrl, /^data:text\/html/);
  assert.ok(opened.record.executeScripts.length >= 2, "the preview refreshes from the live guest");
  assert.match(opened.record.executeScripts[0]!, /data:image\/jpeg;base64,/);
  assert.ok(state.frames >= 2);
  assert.deepEqual(state.requested, [{ tabId: "tab-one", windowId: 7 }]);
  assert.deepEqual(state.leased, ["lease-1"]);
  assert.equal(state.focused.length, 0);

  // Focus alone (macOS hands it to the preview when the owner is minimized or hidden) does not
  // navigate; a click on the preview does (specs/browser-picture-in-picture.md, Lifecycle 6).
  opened.record.emit("focus");
  opened.record.emit("input-event", {}, { type: "mouseMove" });
  opened.record.emit("input-event", {}, { type: "keyDown" });
  assert.deepEqual(state.focused, []);
  opened.record.emit("input-event", {}, { type: "mouseDown" });
  assert.deepEqual(state.focused, ["task-one"]);
  assert.equal(opened.record.options.acceptFirstMouse, true, "the first click reaches the preview");

  // Keyboard path (Lifecycle 6): Return or Space on the focused preview, pressed once and without
  // Command, Control or Option, does what a click does. Other keys, chords and repeats do not.
  const press = (input: Record<string, unknown>) =>
    opened.record.emit("before-input-event", {}, {
      type: "keyDown",
      key: "Enter",
      isAutoRepeat: false,
      shift: false,
      meta: false,
      control: false,
      alt: false,
      ...input,
    });
  press({ key: "a" });
  press({ key: "Tab" });
  press({ meta: true });
  press({ control: true });
  press({ key: " ", alt: true });
  press({ isAutoRepeat: true });
  press({ type: "keyUp" });
  assert.deepEqual(state.focused, ["task-one"], "only Return or Space, once, without a modifier");
  press({});
  press({ key: " " });
  press({ key: "Enter", shift: true });
  assert.deepEqual(state.focused, ["task-one", "task-one", "task-one", "task-one"]);

  // The preview's own window is recognizable, so Main never treats it as a main window (Lifecycle 8).
  assert.equal(state.controller.isPreviewWindow(opened.win), true);
  assert.equal(state.controller.isPreviewWindow({ id: opened.win.id + 1 }), false);
  assert.equal(state.controller.isPreviewWindow(null), false);

  state.controller.dispose();
  assert.equal(opened.record.destroyed, true);
  assert.deepEqual(state.released, ["lease-1"]);
  assert.equal(state.controller.isPreviewWindow(opened.win), false, "a closed preview is no window");
  opened.record.emit("before-input-event", {}, { type: "keyDown", key: "Enter" });
  assert.deepEqual(state.focused.length, 4, "a closed preview's key events do nothing");
});

test("the floating preview is never a command target, except for closing it (Lifecycle 8)", () => {
  const win = (id: number, destroyed = false) => ({ id, isDestroyed: () => destroyed });
  const preview = win(40);
  const owner = win(1);
  const resourceManager = win(2);
  setFloatingPreviewWindowPredicate((candidate) => candidate.id === preview.id);
  try {
    const pick = (focused: ReturnType<typeof win> | null, closesFocusedWindow = false) =>
      pickSenderlessCommandWindow({
        focused,
        closesFocusedWindow,
        mainCommandWindow: () => owner,
        allWindows: () => [preview, owner],
      });
    // The owner window is minimized or hidden and macOS handed key focus to the preview: File >
    // New Task, Zoom and the other commands reach the main command window, as with no focused window.
    assert.equal(pick(preview), owner);
    assert.equal(pick(null), owner);
    // Command-W (Close Active Context) and Close Window close the focused preview itself.
    assert.equal(pick(preview, true), preview);
    // Unchanged for every other window: the focused one, else the main command window.
    assert.equal(pick(owner), owner);
    assert.equal(pick(resourceManager), resourceManager);
    assert.equal(pick(resourceManager, true), resourceManager);
    assert.equal(pick(win(3, true)), owner, "a destroyed focused window is skipped");
    // Without any main window the preview is still not chosen.
    assert.equal(
      pickSenderlessCommandWindow({
        focused: preview,
        closesFocusedWindow: false,
        mainCommandWindow: () => preview,
        allWindows: () => [preview],
      }),
      null,
    );
    assert.equal(withoutFloatingPreview(preview), null);
    assert.equal(withoutFloatingPreview(owner), owner);
    assert.equal(isFloatingPreviewWindow(win(40, true)), false, "a destroyed window is no preview");
    const focusedWindow = (id: number, focused: boolean) => ({ ...win(id), isFocused: () => focused });
    assert.equal(isAnyAttentionWindowFocused([focusedWindow(40, true), focusedWindow(1, false)]), false);
    assert.equal(isAnyAttentionWindowFocused([focusedWindow(40, false), focusedWindow(1, true)]), true);
  } finally {
    setFloatingPreviewWindowPredicate(null);
  }
  assert.equal(isFloatingPreviewWindow(preview), false, "nothing is a preview without the controller");
});

test("a focused floating preview does not count as Orvlet in front for task notifications", async () => {
  const { dispatchTaskNotification, setDesktopNotificationPreferences } = await import(
    "../packages/desktop/src/main/desktopNotifications.ts"
  );
  setDesktopNotificationPreferences(undefined);
  const owner: AttentionWindowStandIn = {
    id: 1,
    focused: false,
    isDestroyed: () => false,
    isFocused: () => owner.focused,
  };
  const preview: AttentionWindowStandIn = {
    id: 40,
    focused: true,
    isDestroyed: () => false,
    isFocused: () => preview.focused,
  };
  attentionWindows.splice(0, attentionWindows.length, owner, preview);
  const sounds: string[] = [];
  const raise = (taskId: string, isDestroyed?: () => boolean) =>
    dispatchTaskNotification({
      event: { sender: { ...(isDestroyed && { isDestroyed }), send: (channel: string) => sounds.push(channel) } } as never,
      payload: { taskId, status: "completed", title: `Task finished: ${taskId}`, body: "Done." },
      logger: { info: () => undefined, warn: () => undefined },
    });
  setFloatingPreviewWindowPredicate((candidate) => candidate.id === preview.id);
  try {
    // The owner is minimized and only the preview has focus: "in the background" delivery applies.
    assert.equal(raise("row950-preview-focused"), true);
    assert.deepEqual(shownNotificationTitles, ["Task finished: row950-preview-focused"]);
    assert.deepEqual(sounds, [PlatformChannels.TaskNotificationSound]);
    raise("row950-destroyed-sender", () => true);
    assert.deepEqual(shownNotificationTitles, ["Task finished: row950-preview-focused"]);
    assert.deepEqual(sounds, [PlatformChannels.TaskNotificationSound]);
    // A focused main window still suppresses it.
    owner.focused = true;
    assert.equal(raise("row950-owner-focused"), false);
    assert.equal(shownNotificationTitles.length, 1);
  } finally {
    setFloatingPreviewWindowPredicate(null);
    attentionWindows.splice(0, attentionWindows.length);
  }
});

test("Main wires the preview into the main window list, menu commands and notifications", async () => {
  // Source wiring only: index.ts is the app entry and cannot be loaded outside Electron.
  const read = (path: string) =>
    readFile(new URL(`../packages/desktop/src/main/${path}`, import.meta.url), "utf8");
  const between = (text: string, from: string, to: string) => {
    const start = text.indexOf(from);
    assert.ok(start >= 0, `found ${from}`);
    return text.slice(start, text.indexOf(to, start + from.length));
  };
  const main = await read("index.ts");
  assert.match(
    main,
    /setFloatingPreviewWindowPredicate\(\(window\) => browserPictureInPicture\?\.isPreviewWindow\(window\) === true\)/u,
  );
  assert.match(
    between(main, "function getMainApplicationWindows()", "function createWindowInstance("),
    /!isFloatingPreviewWindow\(win\)/u,
  );
  assert.match(
    between(main, '.ensurePrimaryWindow("task-menu-new-task")', "executeDesktopCommandForApp("),
    /withoutFloatingPreview\(BrowserWindow\.getFocusedWindow\(\)\) \?\? getMainApplicationWindows\(\)\[0\]/u,
  );
  const commands = await read("desktopCommandHandlers.ts");
  const resolve = between(commands, "function resolveTargetWindow(", "function updateDesktopZoomLevel(");
  assert.match(resolve, /return pickSenderlessCommandWindow\(\{\s+focused: BrowserWindow\.getFocusedWindow\(\),/u);
  assert.doesNotMatch(resolve, /return BrowserWindow\.getFocusedWindow\(\) \?\?/u);
  assert.match(
    between(commands, "case DesktopCommandIds.CloseActiveContext:", "case DesktopCommandIds.CloseWindow:"),
    /if \(targetWindow && isFloatingPreviewWindow\(targetWindow\)\) \{\s+targetWindow\.close\(\);\s+return;/u,
  );
  const notifications = await read("desktopNotifications.ts");
  assert.match(
    between(notifications, "function isAnyAppWindowFocused()", "\n}"),
    /return isAnyAttentionWindowFocused\(BrowserWindow\.getAllWindows\(\)\);/u,
  );
});

test("fits the preview inside smaller displays and rejects an unusable work area", async () => {
  const compact = harness({ workArea: () => ({ x: 50, y: 60, width: 300, height: 200 }) });
  assert.equal(await compact.controller.toggle(scopedRequest()), "opened");
  assert.deepEqual(
    {
      x: compact.created[0]!.record.options.x,
      y: compact.created[0]!.record.options.y,
      width: compact.created[0]!.record.options.width,
      height: compact.created[0]!.record.options.height,
    },
    { x: 50, y: 60, width: 300, height: 200 },
  );
  compact.controller.dispose();

  const unavailable = harness({ workArea: () => ({ x: 0, y: 0, width: 0, height: 200 }) });
  assert.equal(await unavailable.controller.toggle(scopedRequest()), "unavailable");
  assert.equal(unavailable.created.length, 0);
  assert.deepEqual(unavailable.leased, []);
});

test("a second tab replaces the current preview; old asynchronous frames cannot update the new window", async () => {
  let finishOldFrame: ((value: string | null) => void) | undefined;
  const state = harness({
    captureFrame: (source, frameCount) =>
      source.tabId === "tab-one" && frameCount === 1
        ? new Promise((resolve) => {
            finishOldFrame = resolve;
          })
        : Buffer.from(`frame-${frameCount}`).toString("base64"),
  });
  const firstOpen = state.controller.toggle(scopedRequest());
  await wait(0);
  const oldWindow = state.created[0]!;
  assert.equal(oldWindow.record.executeScripts.length, 0, "deferred frames have not been painted");

  const second: BrowserPictureInPictureSource = {
    ...firstSource,
    tabId: "tab-two",
    sessionId: "task-two",
    browserId: "browser-two",
    guestWebContentsId: 20,
    guestGeneration: 1,
  };
  state.activeSources.set(second.tabId, second);
  assert.equal(await state.controller.toggle(scopedRequest(second)), "opened");
  await wait(10);
  assert.equal(oldWindow.record.destroyed, true);
  assert.equal(state.created.length, 2);
  assert.equal(state.created[1]!.record.executeScripts.length, 1);
  finishOldFrame?.(Buffer.from("stale pixels").toString("base64"));
  await wait(0);
  assert.equal(await firstOpen, "unavailable");
  assert.equal(
    oldWindow.record.executeScripts.length,
    0,
    "a replaced guest's pending frame is discarded",
  );
  assert.deepEqual(state.released, ["lease-1"]);
  state.controller.dispose();
  assert.equal(state.released.length, 2);
});

test("rejects sender, workspace, task, remote-session and stale guest mismatches", async () => {
  const state = harness();
  assert.equal(await state.controller.toggle({ ...scopedRequest(), windowId: 8 }), "unavailable");
  assert.equal(
    await state.controller.toggle({ ...scopedRequest(), workspaceKey: "other" }),
    "unavailable",
  );
  assert.equal(
    await state.controller.toggle({ ...scopedRequest(), sessionId: "other-task" }),
    "unavailable",
  );
  assert.equal(
    await state.controller.toggle({ ...scopedRequest(), remoteSessionId: "remote-other" }),
    "unavailable",
  );
  assert.equal(state.created.length, 0);
  assert.equal(state.leased.length, 0);

  state.activeSources.delete(firstSource.tabId);
  assert.equal(await state.controller.toggle(scopedRequest()), "unavailable");
  assert.equal(state.created.length, 0);
});

test("closing the owner window or tab releases the residency lease and stops the frame pump", async () => {
  const state = harness();
  assert.equal(await state.controller.toggle(scopedRequest()), "opened");
  await wait(10);
  const opened = state.created[0]!;
  state.controller.closeForOwnerWindow(firstSource.windowId);
  assert.equal(opened.record.destroyed, true);
  assert.deepEqual(state.released, ["lease-1"]);

  const second: BrowserPictureInPictureSource = {
    ...firstSource,
    tabId: "tab-two",
    sessionId: "task-two",
  };
  state.activeSources.set(second.tabId, second);
  assert.equal(await state.controller.toggle(scopedRequest(second)), "opened");
  await wait(10);
  state.controller.closeForTab(second.tabId, second.windowId);
  assert.equal(state.created[1]!.record.destroyed, true);
  assert.deepEqual(state.released, ["lease-1", "lease-2"]);
  state.controller.dispose();
});

test("closing the floating window directly releases residency and clears its frame timer", async () => {
  const state = harness();
  assert.equal(await state.controller.toggle(scopedRequest()), "opened");
  const opened = state.created[0]!;
  const frameCountAtClose = state.frames;
  opened.record.close();
  await wait(280);

  assert.equal(opened.record.destroyed, true);
  assert.deepEqual(state.released, ["lease-1"]);
  assert.equal(state.frames, frameCountAtClose, "closed previews stop capturing immediately");
  assert.equal(state.controller.isOpenFor(firstSource.tabId, firstSource.windowId), false);
  state.controller.dispose();
  assert.deepEqual(state.released, ["lease-1"], "release is idempotent");
});

test("a re-bound guest closes its preview and discards the old generation", async () => {
  const state = harness();
  assert.equal(await state.controller.toggle(scopedRequest()), "opened");
  await wait(10);
  const opened = state.created[0]!;
  assert.ok(opened.record.executeScripts.length >= 1);

  state.activeSources.set(firstSource.tabId, {
    ...firstSource,
    guestWebContentsId: firstSource.guestWebContentsId + 1,
    guestGeneration: firstSource.guestGeneration + 1,
  });
  await wait(280);

  assert.equal(opened.record.destroyed, true);
  assert.deepEqual(state.released, ["lease-1"]);
  state.controller.dispose();
});

test("Main resolves and captures only the selected current agent guest in its full owner scope", async () => {
  const guest = new PictureInPictureFakeGuest(301);
  let manager: InstanceType<typeof BrowserGuestManager>;
  manager = new BrowserGuestManager(
    undefined,
    1_000,
    undefined,
    (tabId, owner) => {
      setTimeout(() => {
        manager.attachGuest(tabId, guest.id, {
          active: true,
          windowId: owner.windowId,
          workspaceKey: owner.workspaceKey,
          ...(owner.remoteSessionId ? { remoteSessionId: owner.remoteSessionId } : {}),
          sessionId: owner.sessionId,
        });
      }, 0);
    },
    undefined,
    undefined,
    undefined,
    immediateSurfaceCoordinator(),
    {},
    undefined,
    60_000,
  );
  const owner = {
    requestId: "request-new-tab",
    windowId: 7,
    browserId: "browser-main",
    browserGeneration: 3,
    workspaceKey: "/work/current",
    remoteSessionId: "remote-session-a",
    sessionId: "task-current",
    clientMode: "desktop-continuous" as const,
  };
  try {
    const created = await manager.execute(owner, { method: "newTab" });
    assert.equal(created.ok, true, JSON.stringify(created));
    const tabId = created.tab?.tabId;
    assert.ok(tabId);
    await manager.reportResidency({
      tabId,
      windowId: owner.windowId,
      workspaceKey: owner.workspaceKey,
      remoteSessionId: owner.remoteSessionId,
      sessionId: owner.sessionId,
      selected: true,
      visible: true,
      currentTask: true,
      loading: false,
    });

    const source = manager.resolvePictureInPictureSource({
      tabId,
      windowId: owner.windowId,
      workspaceKey: owner.workspaceKey,
      remoteSessionId: owner.remoteSessionId,
      sessionId: owner.sessionId,
    });
    assert.ok(source);
    assert.equal(source.browserId, owner.browserId);
    assert.equal(source.browserGeneration, owner.browserGeneration);
    assert.equal(source.guestWebContentsId, guest.id);
    assert.equal(manager.isPictureInPictureSourceCurrent(source), true);
    assert.deepEqual(
      await manager.capturePictureInPictureFrame(source),
      Buffer.from("exact attached guest pixels"),
    );

    assert.equal(
      manager.resolvePictureInPictureSource({
        tabId,
        windowId: owner.windowId,
        workspaceKey: owner.workspaceKey,
        remoteSessionId: "different-remote-session",
        sessionId: owner.sessionId,
      }),
      null,
    );
    assert.equal(
      manager.resolvePictureInPictureSource({
        tabId,
        windowId: owner.windowId + 1,
        workspaceKey: owner.workspaceKey,
        remoteSessionId: owner.remoteSessionId,
        sessionId: owner.sessionId,
      }),
      null,
    );

    assert.equal(manager.acquirePictureInPictureResidency(source, "pip-lease"), true);
    assert.equal(
      (
        manager as unknown as {
          residencyCoordinator: { get(tabId: string): { captureActive: boolean } };
        }
      ).residencyCoordinator.get(tabId)?.captureActive,
      true,
    );
    const replacementGuest = new PictureInPictureFakeGuest(302);
    assert.equal(
      manager.attachGuest(tabId, replacementGuest.id, {
        active: true,
        windowId: owner.windowId,
        workspaceKey: owner.workspaceKey,
        remoteSessionId: owner.remoteSessionId,
        sessionId: owner.sessionId,
      }).ok,
      true,
    );
    assert.equal(manager.isPictureInPictureSourceCurrent(source), false);
    assert.equal(await manager.capturePictureInPictureFrame(source), null);
    manager.releasePictureInPictureResidency(source, "pip-lease");
    manager.releasePictureInPictureResidency(source, "pip-lease");
    assert.equal(
      (
        manager as unknown as {
          residencyCoordinator: { get(tabId: string): { captureActive: boolean } };
        }
      ).residencyCoordinator.get(tabId)?.captureActive,
      false,
    );
  } finally {
    manager.disposeAll();
    browserGuests.delete(guest.id);
    browserGuests.delete(302);
  }
});

function immediateSurfaceCoordinator() {
  let coordinator: DesktopBrowserScreenshotSurfaceCoordinator;
  coordinator = new DesktopBrowserScreenshotSurfaceCoordinator({
    sendPrepare: (windowId, payload) => {
      coordinator.handleReady({ windowId, senderWebContentsId: 800, payload: { ...payload, surfaceScale: 1 } });
      return true;
    },
    sendRelease: () => undefined,
  });
  return coordinator;
}

let preparedGuestId = 401;
async function preparedManager(options: {
  hold?: boolean;
  unavailable?: boolean;
  invalidate?: boolean;
  rejectPreparation?: boolean;
  native?: () => Promise<{ toPNG(): Buffer }>;
} = {}) {
  const guest = new PictureInPictureFakeGuest(preparedGuestId++);
  const facts = { preparations: [] as Array<{ windowId: number; payload: unknown }>, releases: 0, nativeCalls: 0, order: [] as string[] };
  let coordinator: DesktopBrowserScreenshotSurfaceCoordinator;
  let ready: (() => void) | undefined;
  coordinator = new DesktopBrowserScreenshotSurfaceCoordinator({
    sendPrepare: (windowId, payload) => {
      facts.preparations.push({ windowId, payload }); facts.order.push("prepare");
      if (options.rejectPreparation) return false;
      ready = () => {
        coordinator.handleReady({ windowId, senderWebContentsId: 801, payload: { ...payload, surfaceScale: 1 } }); facts.order.push("ready");
        if (options.invalidate) coordinator.dispose();
      };
      if (!options.hold) ready();
      return true;
    },
    sendRelease: () => { facts.releases += 1; facts.order.push("release"); },
  });
  guest.capturePage = async () => {
    facts.nativeCalls += 1; facts.order.push("native");
    if (options.native) return options.native();
    return { toPNG: () => Buffer.from("native prepared guest pixels") };
  };
  let manager: InstanceType<typeof BrowserGuestManager>;
  manager = new BrowserGuestManager(undefined, 1000, undefined, (tabId, owner) => {
    setTimeout(() => manager.attachGuest(tabId, guest.id, {
      active: true, windowId: owner.windowId, workspaceKey: owner.workspaceKey,
      remoteSessionId: owner.remoteSessionId, sessionId: owner.sessionId,
    }), 0);
  }, undefined, undefined, undefined, options.unavailable ? undefined : coordinator, {}, undefined, 60000);
  const owner = { requestId: "prepared-pip", windowId: 7, workspaceKey: "prepared-workspace", remoteSessionId: "prepared-remote", sessionId: "prepared-task", browserId: "prepared-browser", browserGeneration: 3, clientMode: "desktop-continuous" as const };
  const created = await manager.execute(owner, { method: "newTab" });
  assert.equal(created.ok, true);
  const tabId = created.tab?.tabId; assert.ok(tabId);
  await manager.reportResidency({ tabId, windowId: owner.windowId, workspaceKey: owner.workspaceKey, remoteSessionId: owner.remoteSessionId, sessionId: owner.sessionId, selected: true, visible: true, currentTask: true, loading: false });
  const source = manager.resolvePictureInPictureSource({ tabId, ...owner }); assert.ok(source);
  return { manager, guest, source, owner, facts, coordinator, ready: () => ready?.(), close: () => { coordinator.dispose(); manager.disposeAll(); browserGuests.delete(guest.id); } };
}

test("prepared PiP uses the existing scoped compositor before native capture and releases it", async () => {
  const state = await preparedManager(); const abort = new AbortController();
  try {
    const pixels = await state.manager.capturePictureInPictureFrame(state.source, abort.signal);
    assert.deepEqual(pixels, Buffer.from("native prepared guest pixels"));
    assert.equal(state.facts.preparations.length, 1);
    const p = state.facts.preparations[0]!;
    assert.equal(p.windowId, state.owner.windowId);
    const payload = p.payload as Record<string, unknown>;
    for (const key of ["workspaceKey", "sessionId", "browserId", "browserGeneration"] as const) assert.equal(payload[key], state.source[key]);
    assert.equal(payload.tabId, state.source.tabId); assert.equal(payload.webContentsId, state.guest.id);
    assert.deepEqual(payload.viewport, DEFAULT_AGENT_BROWSER_VIEWPORT);
    assert.deepEqual(state.facts.order, ["prepare", "ready", "native", "release"]);
    assert.equal(state.facts.nativeCalls, 1); assert.equal(state.facts.releases, 1);
  } finally { state.close(); }
});

test("prepared PiP never captures without successful compositor admission", async () => {
  for (const options of [{ unavailable: true }, { rejectPreparation: true }, { invalidate: true }]) {
    const state = await preparedManager(options);
    try {
      assert.equal(await state.manager.capturePictureInPictureFrame(state.source, new AbortController().signal), null);
      assert.equal(state.facts.nativeCalls, 0);
    } finally { state.close(); }
  }
});

test("prepared PiP abort before readiness prevents native capture and releases preparation", async () => {
  const state = await preparedManager({ hold: true }); const abort = new AbortController();
  try {
    const pending = state.manager.capturePictureInPictureFrame(state.source, abort.signal); await wait(0);
    assert.equal(state.facts.nativeCalls, 0); assert.equal(state.facts.preparations.length, 1);
    abort.abort(); assert.equal(await pending, null); assert.equal(state.facts.releases, 1);
    state.ready(); assert.equal(state.facts.nativeCalls, 0);
  } finally { abort.abort(); state.close(); }
});

test("prepared PiP rejects guest replacement while preparation is pending", async () => {
  const state = await preparedManager({ hold: true }); const abort = new AbortController();
  const replacement = new PictureInPictureFakeGuest(preparedGuestId++);
  try {
    const pending = state.manager.capturePictureInPictureFrame(state.source, abort.signal); await wait(0);
    assert.equal(state.manager.attachGuest(state.source.tabId, replacement.id, { active: true, windowId: state.owner.windowId, workspaceKey: state.owner.workspaceKey, remoteSessionId: state.owner.remoteSessionId, sessionId: state.owner.sessionId }).ok, true);
    state.ready(); assert.equal(await pending, null); assert.equal(state.facts.nativeCalls, 0); assert.equal(state.facts.releases, 1);
  } finally { abort.abort(); state.close(); browserGuests.delete(replacement.id); }
});

test("prepared PiP native rejection releases the lease without pixels", async () => {
  const state = await preparedManager({ native: async () => { throw new Error("controlled native capture failure"); } });
  try {
    assert.equal(await state.manager.capturePictureInPictureFrame(state.source, new AbortController().signal), null);
    assert.equal(state.facts.nativeCalls, 1); assert.equal(state.facts.preparations.length, 1); assert.equal(state.facts.releases, 1);
  } finally { state.close(); }
});

test("prepared PiP abort releases its lease but keeps genuine native capture serialized until settlement", async () => {
  let finish: ((value: { toPNG(): Buffer }) => void) | undefined; let calls = 0;
  const state = await preparedManager({ native: () => ++calls === 1 ? new Promise(resolve => { finish = resolve; }) : Promise.resolve({ toPNG: () => Buffer.from("next actual native pixels") }) });
  const abort = new AbortController(); let firstSettled = false;
  try {
    const first = state.manager.capturePictureInPictureFrame(state.source, abort.signal).then(v => { firstSettled = true; return v; }); await wait(0);
    assert.equal(state.facts.nativeCalls, 1); assert.equal(state.facts.preparations.length, 1);
    abort.abort(); await wait(0); assert.equal(state.facts.releases, 1); assert.equal(firstSettled, false, "lease release is not native cancellation");
    const second = state.manager.capturePictureInPictureFrame(state.source, new AbortController().signal); await wait(0);
    assert.equal(state.facts.nativeCalls, 1, "original viewport queue still blocks overlapping native capture");
    finish?.({ toPNG: () => Buffer.from("old aborted native pixels") }); assert.equal(await first, null);
    assert.deepEqual(await second, Buffer.from("next actual native pixels")); assert.equal(state.facts.nativeCalls, 2); assert.equal(state.facts.releases, 2);
  } finally { finish?.({ toPNG: () => Buffer.from("cleanup pixels") }); abort.abort(); state.close(); }
});

test("prepared PiP entry close and owner close abort the same invocation signal", async () => {
  for (const ownerClose of [false, true]) {
    let signal: AbortSignal | undefined;
    const state = harness({ captureFrame: (_source, _count, currentSignal) => { signal = currentSignal; return Buffer.from("control pixels").toString("base64"); } });
    try {
      assert.equal(await state.controller.toggle(scopedRequest()), "opened"); assert.ok(signal instanceof AbortSignal); assert.equal(signal.aborted, false);
      if (ownerClose) state.controller.closeForOwnerWindow(firstSource.windowId); else state.controller.close();
      assert.equal(signal.aborted, true); assert.deepEqual(state.released, ["lease-1"]);
    } finally { state.controller.dispose(); }
  }
});

test("prepared PiP replacement aborts only the former entry and preserves the new owner", async () => {
  const signals: AbortSignal[] = [];
  const state = harness({ captureFrame: (_source, _count, signal) => { assert.ok(signal); signals.push(signal); return Buffer.from("control pixels").toString("base64"); } });
  try {
    assert.equal(await state.controller.toggle(scopedRequest()), "opened");
    const second = { ...firstSource, tabId: "prepared-second", guestWebContentsId: 25, guestGeneration: 1 };
    state.activeSources.set(second.tabId, second); assert.equal(await state.controller.toggle(scopedRequest(second)), "opened");
    assert.equal(signals[0]!.aborted, true); assert.equal(signals[1]!.aborted, false);
    assert.deepEqual(state.released, ["lease-1"]);
  } finally { state.controller.dispose(); }
});

type ActivityProbe = { target: "owner" | "guest"; settled: boolean; resolve(): void; reject(error: Error): void };
function activityFactory(options: { timeoutMs?: number; synchronousGuestError?: Error; guestHost?: number } = {}) {
  const probes: ActivityProbe[] = [];
  const messages: Array<{ channel: string; payload: BrowserViewScreenshotSurfacePreparePayload; pending: number }> = [];
  let guestHost = options.guestHost ?? 1;
  let guestCalls = 0;
  const capture = (target: ActivityProbe["target"]) => (rect: unknown): Promise<unknown> => {
    assert.deepEqual(rect, { x: 0, y: 0, width: 1, height: 1 });
    if (target === "guest" && ++guestCalls === 1 && options.synchronousGuestError) throw options.synchronousGuestError;
    return new Promise((resolve, reject) => {
      const probe: ActivityProbe = { target, settled: false,
        resolve: () => { probe.settled = true; resolve({}); },
        reject: error => { probe.settled = true; reject(error); },
      };
      probes.push(probe);
    });
  };
  const owner = { isDestroyed: () => false, webContents: { id: 1, isDestroyed: () => false,
    capturePage: capture("owner"), send: (channel: string, payload: unknown) => {
      messages.push({ channel, payload: payload as BrowserViewScreenshotSurfacePreparePayload, pending: probes.filter(p => !p.settled).length });
    },
  } };
  const guest = { id: 6, isDestroyed: () => false, get hostWebContents() { return { id: guestHost }; }, capturePage: capture("guest") };
  const coordinator = createDesktopBrowserScreenshotSurfaceCoordinator({ fromId: id => id === 1 ? owner : null,
    fromWebContentsId: id => id === 6 ? guest : null, allowTransparentWindowBootstrap: false,
    timeoutMs: options.timeoutMs ?? 1000, activityTimeoutMs: 1000,
  });
  const prepares = () => messages.filter(m => m.channel === PlatformChannels.BrowserViewScreenshotSurfacePrepare);
  const releases = () => messages.filter(m => m.channel === PlatformChannels.BrowserViewScreenshotSurfaceRelease);
  const pending = (target?: ActivityProbe["target"]) => probes.filter(p => !p.settled && (!target || p.target === target));
  const begin = (requestId: string, browserGeneration = 1) => {
    const abort = new AbortController();
    const input = { requestId, windowId: 1, workspaceKey: "owned-test-workspace", sessionId: "owned-test-session",
      browserId: "owned-test-browser", browserGeneration, tabId: "owned-test-tab", webContentsId: 6,
      viewport: { width: 1280, height: 720 }, signal: abort.signal };
    const result = coordinator.prepare(input).then(lease => ({ lease, error: undefined }), error => ({ lease: undefined, error: error as Error }));
    return { abort, input, result };
  };
  const ready = (payload: BrowserViewScreenshotSurfacePreparePayload, senderWebContentsId = 1) => coordinator.handleReady({
    windowId: 1, senderWebContentsId, payload: { ...payload, surfaceScale: 1 },
  });
  const settle = async (target?: ActivityProbe["target"]) => { for (const p of pending(target)) p.resolve(); await nextTurn(); };
  const close = async () => { coordinator.dispose(); for (let i = 0; i < 3; i++) await settle(); assert.equal(pending().length, 0); };
  return { coordinator, probes, prepares, releases, pending, begin, ready, settle, close,
    setGuestHost: (id: number) => { guestHost = id; }, guestCalls: () => guestCalls };
}

test("actual activity factory keeps cancelled preparation alive until all original native probes drain", async () => {
  const s = activityFactory(); const first = s.begin("pip:drain");
  try {
    assert.equal(s.pending("guest").length, 2); first.abort.abort();
    assert.match((await first.result).error!.message, /cancelled/);
    assert.equal(s.releases().length, 0, "No compositor release before original activity promises settle");
    await s.settle("guest"); assert.equal(s.releases().length, 0, "Owner probes also belong to the preparation lifetime");
    await s.settle("owner"); assert.equal(s.releases().length, 1); assert.equal(s.releases()[0]!.pending, 0);
  } finally { await s.close(); }
});

test("actual activity factory refuses replacement probes over an unresolved released lifetime", async () => {
  const s = activityFactory(); const first = s.begin("pip:first"); let second: ReturnType<typeof s.begin> | undefined;
  try {
    first.abort.abort(); await first.result; await nextTurn(); second = s.begin("pip:replacement", 2);
    assert.equal(s.pending("guest").length, 2, "Replacement must not add probes over the originals");
    assert.equal(s.prepares().length, 1); assert.equal(s.releases().length, 0);
    await s.settle(); assert.equal(s.prepares().length, 2); assert.equal(s.pending("guest").length, 2);
    assert.equal(s.releases()[0]!.payload.requestId, "pip:first"); assert.equal(s.releases()[0]!.pending, 0);
    second.abort.abort(); await second.result;
  } finally { second?.abort.abort(); await s.close(); }
});

test("actual prepared activity release stops probes without treating release as native settlement", async () => {
  const s = activityFactory(); const request = s.begin("pip:ready");
  try {
    s.ready(s.prepares()[0]!.payload); const { lease, error } = await request.result; assert.equal(error, undefined); assert.ok(lease);
    lease.release(); lease.release(); assert.equal(s.releases().length, 0); assert.equal(s.pending().length, 4);
    await s.settle(); assert.equal(s.releases().length, 1); const calls = s.probes.length;
    await wait(210); assert.equal(s.probes.length, calls, "Last release stops the paced pump");
  } finally { await s.close(); }
});

test("fatal activity rejection drains the pipelined next probe before compositor release", async () => {
  const s = activityFactory(); const request = s.begin("pip:fatal");
  try {
    s.pending("guest")[0]!.reject(new Error("native fatal capture failure"));
    assert.match((await request.result).error!.message, /capture failed for guest/);
    assert.equal(s.pending("guest").length, 1); assert.equal(s.releases().length, 0);
    await s.settle(); assert.equal(s.releases().length, 1); assert.equal(s.releases()[0]!.pending, 0);
  } finally { await s.close(); }
});

test("transient recovery cannot start another probe after cancellation while its next probe is pending", async () => {
  const s = activityFactory(); const request = s.begin("pip:transient");
  try {
    s.pending("guest")[0]!.reject(new Error("UnknownVizError")); await nextTurn();
    request.abort.abort(); assert.match((await request.result).error!.message, /cancelled/);
    await s.settle("guest"); assert.equal(s.guestCalls(), 2, "A successful pipelined retry must not restart a stopped lifetime");
    assert.equal(s.releases().length, 0); await s.settle("owner"); assert.equal(s.releases().length, 1);
  } finally { await s.close(); }
});

test("synchronous native failure preserves drain ownership of an already started pipelined probe", async () => {
  const s = activityFactory({ synchronousGuestError: new Error("native synchronous capture failure") }); const request = s.begin("pip:sync");
  try {
    assert.match((await request.result).error!.message, /capture failed for guest/); assert.equal(s.guestCalls(), 2);
    assert.equal(s.pending("guest").length, 1); assert.equal(s.releases().length, 0);
    await s.settle(); assert.equal(s.releases().length, 1); assert.equal(s.releases()[0]!.pending, 0);
  } finally { await s.close(); }
});

test("owner close rejects the matching preparation promptly but retains the original native drain", async () => {
  const s = activityFactory(); const request = s.begin("pip:owner-close");
  try {
    s.coordinator.handleWindowDestroyed(99); assert.equal(s.releases().length, 0); assert.equal(s.pending().length, 4);
    s.coordinator.handleWindowDestroyed(1); assert.match((await request.result).error!.message, /window destroyed/);
    assert.equal(s.releases().length, 0); await s.settle(); assert.equal(s.releases().length, 1);
  } finally { await s.close(); }
});

test("cancelled readiness cannot release drain or admit a different browser generation", async () => {
  const s = activityFactory(); const old = s.begin("pip:old", 1); let next: ReturnType<typeof s.begin> | undefined;
  try {
    const oldPayload = s.prepares()[0]!.payload; old.abort.abort(); await old.result;
    next = s.begin("pip:new", 2); s.ready(oldPayload); assert.equal(s.prepares().length, 1); assert.equal(s.releases().length, 0);
    await s.settle(); const current = s.prepares()[1]!.payload; assert.equal(current.browserGeneration, 2);
    let delivered = false; void next.result.then(() => { delivered = true; }); s.ready(oldPayload); await nextTurn(); assert.equal(delivered, false);
    s.ready({ ...current, browserGeneration: 1 }); await nextTurn(); assert.equal(delivered, false);
    s.ready(current); const { lease } = await next.result; assert.ok(lease); lease.release();
    assert.equal(s.releases().length, 1); await s.settle(); assert.equal(s.releases().length, 2);
  } finally { next?.abort.abort(); await s.close(); }
});

test("activity factory preserves owner admission checks and disposal never substitutes for drain", async () => {
  const s = activityFactory({ guestHost: 99 });
  try {
    const denied = s.begin("pip:foreign"); assert.match((await denied.result).error!.message, /could not be acquired/);
    assert.equal(s.probes.length, 0); assert.equal(s.prepares().length, 0);
    s.setGuestHost(1); const admitted = s.begin("pip:owned"); assert.equal(s.pending().length, 4);
    s.coordinator.dispose(); assert.match((await admitted.result).error!.message, /disposed/); assert.equal(s.releases().length, 0);
    const after = s.begin("pip:after-disposal"); assert.match((await after.result).error!.message, /disposed/);
    assert.equal(s.probes.length, 4); await s.settle(); assert.equal(s.releases().length, 1);
  } finally { await s.close(); }
});

test("preparation timeout rejects promptly while native activity promises retain the surface", async () => {
  const s = activityFactory({ timeoutMs: 25 }); const request = s.begin("pip:timeout");
  try {
    assert.match((await request.result).error!.message, /timed out/); assert.equal(s.pending().length, 4);
    assert.equal(s.releases().length, 0); await s.settle(); assert.equal(s.releases().length, 1);
  } finally { await s.close(); }
});
