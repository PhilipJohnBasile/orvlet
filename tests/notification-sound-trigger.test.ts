// Run with: pnpm exec tsx --test tests/notification-sound-trigger.test.ts
// Notification sound, Main side (specs/tool-approvals.md, "Notifications"): the desktop main
// process shows a task notification (always silent at the system level) and asks the window that
// raised it for the app's own sound on `PlatformChannels.TaskNotificationSound` only when that
// event's notification is shown and its sound switch is on; the preload relays that request to
// the renderer as a `window.postMessage(InternalChannels.TaskNotificationSound)`, which the
// renderer entry turns into `playTaskNotificationSound()` (the player and its switch are covered by
// packages/ui/test/taskNotificationSound.test.ts). Electron is the external boundary: a recording
// stand-in for Notification, BrowserWindow, app.dock and ipcRenderer.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";

interface ShownNotification {
  options: { title: string; body: string; silent?: boolean };
  shown: number;
}
interface ElectronStandIn {
  focused: boolean;
  notifications: ShownNotification[];
  bounces: string[];
  ipcHandlers: Map<string, (...args: unknown[]) => void>;
}
const electron: ElectronStandIn = { focused: false, notifications: [], bounces: [], ipcHandlers: new Map() };
(globalThis as { __electronStandIn?: ElectronStandIn }).__electronStandIn = electron;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      const source = [
        "const s = globalThis.__electronStandIn;",
        "const noop = () => undefined;",
        "const anything = () => new Proxy(function () {}, { get: (_t, key) => key === 'then' ? undefined : anything(), apply: () => undefined });",
        "export class Notification {",
        "  static isSupported() { return true; }",
        "  constructor(options) { this.record = { options, shown: 0 }; s.notifications.push(this.record); }",
        "  on() { return this; } once() { return this; }",
        "  show() { this.record.shown += 1; }",
        "}",
        "const window = { id: 7, isDestroyed: () => false, isFocused: () => s.focused };",
        "export class BrowserWindow {",
        "  static getAllWindows() { return [window]; }",
        "  static fromWebContents() { return window; }",
        "  static fromId() { return window; }",
        "}",
        "export const app = { dock: { bounce: (kind) => s.bounces.push(kind), show: noop }, show: noop, focus: noop };",
        "export const ipcRenderer = { on: (channel, handler) => { s.ipcHandlers.set(channel, handler); }, once: noop, send: noop, sendSync: noop, invoke: async () => undefined, removeListener: noop, removeAllListeners: noop, off: noop, postMessage: noop };",
        "export const contextBridge = { exposeInMainWorld: noop };",
        "export const webFrame = anything();",
        "export const webUtils = anything();",
        "export default { Notification, BrowserWindow, app, ipcRenderer, contextBridge, webFrame, webUtils };",
      ].join("\n");
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { InternalChannels, PlatformChannels } = await import("../packages/shared/src/channels.ts");
const { DEFAULT_NOTIFICATION_PREFERENCES } = await import("../packages/shared/src/notification-preferences.ts");
const { dispatchTaskNotification, setDesktopNotificationPreferences } = await import(
  "../packages/desktop/src/main/desktopNotifications.ts"
);

const logger = { info: () => undefined, warn: () => undefined };
let taskCounter = 0;
const sentArgs: unknown[][] = [];

function raise(status: "completed" | "failed" | "permission_request" = "completed", taskId = `task-${(taskCounter += 1)}`) {
  const sent: string[] = [];
  const event = { sender: { isDestroyed: () => false, send: (channel: string, ...args: unknown[]) => { sent.push(channel); sentArgs.push(args); } } };
  const shown = dispatchTaskNotification({
    event: event as never,
    payload: {
      taskId,
      status,
      ...(status === "permission_request" ? { requestId: `request-${taskId}` } : {}),
      title: "Task finished: Fix the build",
      body: "The build passes.",
    },
    logger,
  });
  return { shown, sounds: sent.filter((channel) => channel === PlatformChannels.TaskNotificationSound).length };
}

test("Main asks the window for the sound only with a shown notification whose sound is on", () => {
  // Defaults: shown in the background, with sound; the system notification itself is silent.
  electron.focused = false;
  setDesktopNotificationPreferences(undefined);
  const before = electron.notifications.length;
  assert.deepEqual(raise(), { shown: true, sounds: 1 });
  const notification = electron.notifications.at(-1)!;
  assert.equal(electron.notifications.length, before + 1);
  assert.equal(notification.shown, 1);
  assert.equal(notification.options.silent, true, "only the app's own sound plays");

  // The same task finishing twice within the duplicate window notifies (and sounds) once.
  assert.deepEqual(raise("completed", "task-dup"), { shown: true, sounds: 1 });
  assert.deepEqual(raise("completed", "task-dup"), { shown: false, sounds: 0 });

  // The per-event sound switch silences only the sound of that event.
  setDesktopNotificationPreferences({
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    sounds: { ...DEFAULT_NOTIFICATION_PREFERENCES.sounds, taskFinished: false },
  });
  assert.deepEqual(raise("completed"), { shown: true, sounds: 0 });
  assert.deepEqual(raise("failed"), { shown: true, sounds: 1 }, "an error keeps its own sound");

  // "Only in the background": nothing, and no sound, while a window is focused.
  setDesktopNotificationPreferences(undefined);
  electron.focused = true;
  assert.deepEqual(raise(), { shown: false, sounds: 0 });
  // "Always" notifies with sound in a focused window too.
  setDesktopNotificationPreferences({
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    levels: { ...DEFAULT_NOTIFICATION_PREFERENCES.levels, taskFinished: "always" },
  });
  assert.deepEqual(raise(), { shown: true, sounds: 1 });
  // "Never" is silent as well.
  electron.focused = false;
  setDesktopNotificationPreferences({
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    levels: { ...DEFAULT_NOTIFICATION_PREFERENCES.levels, taskFinished: "never" },
  });
  assert.deepEqual(raise(), { shown: false, sounds: 0 });

  // An approval in the background sounds and bounces the Dock icon on macOS.
  setDesktopNotificationPreferences(undefined);
  const bounces = electron.bounces.length;
  assert.deepEqual(raise("permission_request"), { shown: true, sounds: 1 });
  assert.equal(electron.bounces.length - bounces, process.platform === "darwin" ? 1 : 0);

  // A payload without the renderer's text is refused before anything plays.
  const sent: string[] = [];
  const refused = dispatchTaskNotification({
    event: { sender: { send: (channel: string) => sent.push(channel) } } as never,
    payload: { taskId: "task-empty", status: "completed", title: " ", body: "" },
    logger,
  });
  assert.equal(refused, false);
  assert.deepEqual(sent, []);
});

test("the preload relays Main's sound request to the renderer, which plays it", async () => {
  const posted: Array<{ message: unknown; origin: string }> = [];
  const dom = new JSDOM("<!doctype html><title>Orvlet</title>", { url: "http://localhost/index.html" });
  dom.window.postMessage = ((message: unknown, origin: string) => void posted.push({ message, origin })) as never;
  const globals = { window: dom.window, document: dom.window.document };
  const prior = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  try {
    await import("../packages/desktop/src/preload/index.ts");
    const handler = electron.ipcHandlers.get(PlatformChannels.TaskNotificationSound);
    assert.ok(handler, "the preload listens for the sound request");
    handler({}, undefined);
    assert.deepEqual(posted.at(-1), { message: { channel: InternalChannels.TaskNotificationSound, sound: "default" }, origin: "*" });
    // Main names the bundled sound; anything else plays Default (specs/app-ui-refresh-2026-10.md §12).
    handler({}, "classic");
    assert.deepEqual(posted.at(-1), { message: { channel: InternalChannels.TaskNotificationSound, sound: "classic" }, origin: "*" });
    handler({}, "../../etc/passwd");
    assert.deepEqual(posted.at(-1), { message: { channel: InternalChannels.TaskNotificationSound, sound: "default" }, origin: "*" });
  } finally {
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
  // The renderer entry maps exactly that message to the player.
  const renderer = await readFile(join(import.meta.dirname, "../packages/desktop/src/renderer/src/main.tsx"), "utf8");
  assert.match(
    renderer,
    /const notificationSound = parseTaskNotificationSoundMessage\(event\.data\);\s*if \(notificationSound\) \{\s*void playTaskNotificationSound\(notificationSound\);/u,
  );
});

// ── Sound choices (specs/app-ui-refresh-2026-10.md §12, ledger row 1843) ──

const { setNotificationSoundCatalogForTests } = await import(
  "../packages/desktop/src/main/desktopNotificationSoundCatalog.ts"
);

function raiseWithSound(status: "completed" | "failed" | "permission_request" = "completed") {
  sentArgs.length = 0;
  const result = raise(status);
  return { ...result, args: sentArgs.map((args) => args[0]) };
}

test("Main sends the chosen bundled sound, and nothing for None", () => {
  electron.focused = false;
  setDesktopNotificationPreferences(undefined);
  assert.deepEqual(raiseWithSound().args, ["default"]);
  setDesktopNotificationPreferences({
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    soundChoices: { ...DEFAULT_NOTIFICATION_PREFERENCES.soundChoices, taskFinished: "classic", approvalNeeded: "none" },
  });
  const finished = raiseWithSound("completed");
  assert.equal(finished.shown, true);
  assert.deepEqual(finished.args, ["classic"], "Task finished plays Classic");
  const approval = raiseWithSound("permission_request");
  assert.equal(approval.shown, true, "None still shows the notification");
  assert.deepEqual(approval.args, [], "None plays nothing");
  assert.deepEqual(raiseWithSound("failed").args, ["default"], "an event keeps its own choice");
  setDesktopNotificationPreferences(undefined);
});

test("a system or imported sound plays natively, and falls back to Default in the window when it cannot", async () => {
  electron.focused = false;
  const played: string[] = [];
  let canPlay = true;
  setNotificationSoundCatalogForTests({
    listSystem: async () => [],
    listImported: async () => [],
    importFile: async () => ({ ok: false, error: "unused" }),
    remove: async () => false,
    resolveNativePath: async () => null,
    playNative: async (choice) => {
      played.push(choice);
      return canPlay;
    },
  });
  try {
    const fileChoice = "file:0a1b2c3d-0a1b-4c3d-8a1b-0a1b2c3d4e5f.wav";
    setDesktopNotificationPreferences({
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      soundChoices: { ...DEFAULT_NOTIFICATION_PREFERENCES.soundChoices, taskFinished: "system:Glass", question: fileChoice },
    });
    const system = raiseWithSound("completed");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(played, ["system:Glass"]);
    assert.deepEqual(system.args, [], "the window is not asked while the system player plays");
    canPlay = false;
    sentArgs.length = 0;
    raise("completed");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(played, ["system:Glass", "system:Glass"]);
    assert.deepEqual(sentArgs.map((args) => args[0]), ["default"], "a sound that cannot play falls back to Default");
  } finally {
    setNotificationSoundCatalogForTests(null);
    setDesktopNotificationPreferences(undefined);
  }
});
