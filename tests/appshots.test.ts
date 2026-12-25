// Appshots (specs/appshots.md): the Main-side shortcut, permission check, capture and delivery,
// with a fake global shortcut, fake windows and a fake helper process. No real capture happens.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  appshotDeliverySchema,
  appshotFileName,
  DEFAULT_APPSHOT_SHORTCUT,
  describeAppshotFailure,
  formatAppshotAppText,
  PlatformChannels,
  validateQuickEntryShortcut,
  type AppshotDelivery,
} from "../packages/shared/src/index.ts";
import { createDesktopAppshots } from "../packages/desktop/src/main/appshots/desktopAppshots.ts";
import { createComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import {
  createComputerUseController,
  type AppshotCaptureResult,
} from "../packages/desktop/src/main/computerUse/computerUseController.ts";

function fakeShortcuts() {
  const registered = new Map<string, () => void>();
  return {
    registered,
    register(accelerator: string, callback: () => void) {
      registered.set(accelerator, callback);
      return true;
    },
    unregister(accelerator: string) {
      registered.delete(accelerator);
    },
  };
}

function fakeWindow() {
  const sent: Array<{ channel: string; payload: AppshotDelivery }> = [];
  const calls: string[] = [];
  return {
    sent,
    calls,
    window: {
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: () => calls.push("restore"),
      show: () => calls.push("show"),
      focus: () => calls.push("focus"),
      webContents: {
        isDestroyed: () => false,
        send: (channel: string, payload: unknown) => sent.push({ channel, payload: payload as AppshotDelivery }),
      },
    },
  };
}

const logger = { info: () => {}, warn: () => {} };

test("the shortcut is off by default, registered only when enabled, and follows the setting", () => {
  const shortcuts = fakeShortcuts();
  const appshots = createDesktopAppshots({
    platform: "darwin",
    globalShortcut: shortcuts,
    screenAccessStatus: () => "granted",
    captureFrontmostWindow: async () => ({ ok: false, code: "no_window" }),
    targetWindow: () => null,
    channel: PlatformChannels.AppshotDelivered,
    logger,
  });
  assert.equal(shortcuts.registered.size, 0);
  assert.equal(appshots.status().enabled, false);
  appshots.applySettings({ enabled: true });
  assert.deepEqual([...shortcuts.registered.keys()], [DEFAULT_APPSHOT_SHORTCUT]);
  assert.equal(appshots.status().shortcut, DEFAULT_APPSHOT_SHORTCUT);
  appshots.applySettings({ enabled: true, shortcut: "CmdOrCtrl+Alt+S" });
  assert.deepEqual([...shortcuts.registered.keys()], ["CmdOrCtrl+Alt+S"]);
  appshots.setSuspended(true);
  assert.equal(shortcuts.registered.size, 0, "suspended while a shortcut is being recorded");
  appshots.setSuspended(false);
  assert.equal(shortcuts.registered.size, 1);
  appshots.applySettings({ enabled: false });
  assert.equal(shortcuts.registered.size, 0);
  appshots.dispose();
  assert.ok(validateQuickEntryShortcut(DEFAULT_APPSHOT_SHORTCUT).ok, "the default passes the shortcut validation");

  const linux = fakeShortcuts();
  const elsewhere = createDesktopAppshots({
    platform: "linux",
    globalShortcut: linux,
    screenAccessStatus: () => "granted",
    captureFrontmostWindow: async () => ({ ok: false, code: "no_window" }),
    targetWindow: () => null,
    channel: PlatformChannels.AppshotDelivered,
    logger,
  });
  elsewhere.applySettings({ enabled: true });
  assert.equal(linux.registered.size, 0);
  assert.equal(elsewhere.status().supported, false);
});

test("without Screen Recording nothing is captured and the window says so", async () => {
  let captures = 0;
  const target = fakeWindow();
  const appshots = createDesktopAppshots({
    platform: "darwin",
    globalShortcut: fakeShortcuts(),
    screenAccessStatus: () => "not-determined",
    captureFrontmostWindow: async () => {
      captures += 1;
      return { ok: false, code: "no_window" };
    },
    targetWindow: () => target.window,
    channel: PlatformChannels.AppshotDelivered,
    logger,
  });
  await appshots.trigger();
  assert.equal(captures, 0, "the helper is never asked, so no prompt can appear");
  assert.deepEqual(target.sent, [
    { channel: PlatformChannels.AppshotDelivered, payload: { ok: false, code: "screen_recording_permission_missing" } },
  ]);
  assert.deepEqual(target.calls, ["restore", "show", "focus"]);
  assert.match(describeAppshotFailure("screen_recording_permission_missing"), /Screen Recording permission/u);
});

test("a capture is delivered to the command window, one at a time", async () => {
  const target = fakeWindow();
  let release: (value: AppshotCaptureResult) => void = () => {};
  let captures = 0;
  const appshots = createDesktopAppshots({
    platform: "darwin",
    globalShortcut: fakeShortcuts(),
    screenAccessStatus: () => "granted",
    captureFrontmostWindow: () => {
      captures += 1;
      return new Promise<AppshotCaptureResult>((resolve) => {
        release = resolve;
      });
    },
    targetWindow: () => target.window,
    channel: PlatformChannels.AppshotDelivered,
    logger,
    now: () => 1_700_000_000_000,
  });
  const first = appshots.trigger();
  const second = appshots.trigger();
  release({ ok: true, app: "Preview", windowTitle: "chart.png", mimeType: "image/jpeg", data: "AAAA", width: 10, height: 8 });
  await Promise.all([first, second]);
  assert.equal(captures, 1, "a second press while capturing is ignored");
  assert.equal(target.sent.length, 1);
  const payload = target.sent[0]!.payload;
  assert.ok(appshotDeliverySchema.safeParse(payload).success);
  assert.deepEqual(payload, {
    ok: true,
    app: "Preview",
    windowTitle: "chart.png",
    mimeType: "image/jpeg",
    data: "AAAA",
    width: 10,
    height: 8,
    capturedAt: 1_700_000_000_000,
  });
});

test("file names are safe and say which app", () => {
  const at = new Date(2026, 8, 26, 9, 5, 7);
  assert.equal(appshotFileName("Preview", at, "image/jpeg"), "Window capture Preview 09-05-07.jpg");
  assert.equal(appshotFileName("a/b:c", at, "image/png"), "Window capture a b c 09-05-07.png");
  assert.equal(appshotFileName("", at, "image/jpeg"), "Window capture App 09-05-07.jpg");
});

// ── The capture itself, through the screenshot-only helper (fake) ──

const FAKE_HELPER = `
const readline = require("node:readline");
const fs = require("node:fs");
const front = JSON.parse(process.env.FAKE_FRONT ?? "{}");
const screen = process.env.FAKE_SCREEN !== "0";
const ax = process.env.FAKE_AX === "1";
const log = (line) => { if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, line + "\\n"); };
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 6, helperVersion: "test", osVersion: "0" }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  log(request.method + " " + JSON.stringify(request.params ?? {}));
  const reply = (body) => process.stdout.write(JSON.stringify({ type: "response", id: request.id, ...body }) + "\\n");
  if (request.method === "permissions") return reply({ ok: true, result: { accessibility: ax, screenRecording: screen } });
  if (request.method === "frontmostWindow") return reply({ ok: true, result: front });
  if (request.method === "screenshot") {
    return reply({ ok: true, result: { app: front.app, windowTitle: "Doc " + request.params.windowId + " " + request.params.app + " " + request.params.maxImageEdge + (request.params.observeOnly === true ? " observe-only" : ""), coordinateSpace: "x", screenshot: { mimeType: "image/jpeg", data: "QUJD", width: 30, height: 20 } } });
  }
  if (request.method === "requestPermission") {
    if (!process.env.FAKE_LOG) process.exit(3);
    return reply({ ok: true, result: { accessibility: ax, requested: request.params.kind } });
  }
  if (request.method === "getAppState") {
    if (process.env.FAKE_AX_FAIL === "1") return reply({ ok: false, error: { code: "timeout", message: "the app stopped answering" } });
    const big = process.env.FAKE_AX_BIG === "1";
    const elements = big
      ? Array.from({ length: 500 }, (_, i) => ({ index: i, parent: null, depth: 0, role: "static text", title: "row " + i + " " + "x".repeat(80), actions: [] }))
      : [
          { index: 0, parent: null, depth: 0, role: "window", title: "chart.png", actions: [] },
          { index: 1, parent: 0, depth: 1, role: "button", title: "Zoom In", actions: [] },
          { index: 2, parent: 0, depth: 1, role: "static text", value: "42 items selected", actions: [] },
          { index: 3, parent: null, depth: 0, role: "toolbar", actions: [] },
        ];
    return reply({ ok: true, result: { snapshotId: 1, app: front.app, windowTitle: "chart.png", windowWidth: 10, windowHeight: 8, coordinateSpace: "x", elements, truncated: false } });
  }
  reply({ ok: false, error: { code: "unknown_method", message: request.method } });
});
`;

function captureController(env: Record<string, string>, spawned: { count: number }) {
  return createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake",
    createHelper: () =>
      createComputerUseHelperClient({
        executablePath: process.execPath,
        logger,
        startTimeoutMs: 5_000,
        forceKillDelayMs: 500,
        spawnProcess: () => {
          spawned.count += 1;
          return spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
        },
      }),
    hostProcessIds: [4242],
    hostBundleIds: ["app.orvlet.desktop"],
    indicator: { show: () => {}, hide: () => {} },
    onStatusChanged: () => {},
    logger,
    previewHelperIdleMs: 50,
  });
}

test("the capture targets the exact front window and refuses Orvlet and password apps", async (t) => {
  const spawned = { count: 0 };
  const front = { app: { name: "Preview", bundleId: "com.apple.Preview", pid: 77 }, window: { windowId: 555, title: "chart.png" } };
  const ok = captureController({ FAKE_FRONT: JSON.stringify(front) }, spawned);
  t.after(() => ok.dispose());
  const result = await ok.captureFrontmostWindow();
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.app, "Preview");
  assert.equal(result.ok && result.windowTitle, "Doc 555 pid:77 2048 observe-only", "observe-only screenshot of windowId 555 of pid 77 at 2048 px");
  assert.equal(result.ok && result.data, "QUJD");

  const cases: Array<[unknown, string]> = [
    [{ app: { name: "Orvlet", bundleId: "app.orvlet.desktop", pid: 1 }, window: { windowId: 1 } }, "orvlet_frontmost"],
    [{ app: { name: "Electron", pid: 4242 }, window: { windowId: 1 } }, "orvlet_frontmost"],
    [{ app: { name: "1Password", bundleId: "com.1password.1password", pid: 9 }, window: { windowId: 1 } }, "app_forbidden"],
    [{ app: { name: "Finder", bundleId: "com.apple.finder", pid: 3 } }, "no_window"],
  ];
  for (const [value, code] of cases) {
    const controller = captureController({ FAKE_FRONT: JSON.stringify(value) }, spawned);
    const refused = await controller.captureFrontmostWindow();
    await controller.dispose();
    assert.equal(!refused.ok && refused.code, code, JSON.stringify(value));
  }
});

test("the capture checks Screen Recording without prompting", async (t) => {
  const spawned = { count: 0 };
  const controller = captureController({ FAKE_SCREEN: "0", FAKE_FRONT: "{}" }, spawned);
  t.after(() => controller.dispose());
  const result = await controller.captureFrontmostWindow();
  assert.equal(!result.ok && result.code, "screen_recording_permission_missing");
  // The fake helper exits if it is ever asked to request a permission; it is still serving.
  const again = await controller.captureFrontmostWindow();
  assert.equal(!again.ok && again.code, "screen_recording_permission_missing");
  assert.equal(spawned.count, 1, "one screenshot-only helper served both captures");
  const missing = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: null,
    createHelper: () => {
      throw new Error("never");
    },
    hostProcessIds: [],
    hostBundleIds: [],
    indicator: { show: () => {}, hide: () => {} },
    onStatusChanged: () => {},
    logger,
  });
  const unavailable = await missing.captureFrontmostWindow();
  assert.equal(!unavailable.ok && unavailable.code, "helper_unavailable");
});

// ── Include app text (row 3151, specs/appshots.md "Include app text") ──

function helperLog(): { file: string; read(): string[] } {
  const file = join(mkdtempSync(join(tmpdir(), "appshots-ax-")), "calls.log");
  return {
    file,
    read: () => {
      try {
        return readFileSync(file, "utf8").trim().split("\n").filter((line) => line.length > 0);
      } catch {
        return [];
      }
    },
  };
}

test("Include app text is off by default: no accessibility call, no text on the delivery", async (t) => {
  const spawned = { count: 0 };
  const log = helperLog();
  const front = { app: { name: "Preview", bundleId: "com.apple.Preview", pid: 77 }, window: { windowId: 555, title: "chart.png" } };
  const controller = captureController({ FAKE_FRONT: JSON.stringify(front), FAKE_AX: "1", FAKE_LOG: log.file }, spawned);
  t.after(() => controller.dispose());
  const result = await controller.captureFrontmostWindow();
  assert.equal(result.ok, true);
  assert.ok(result.ok && result.appText === undefined, "no text without the switch");
  assert.ok(!log.read().some((line) => line.startsWith("getAppState")), "the tree is never read with the switch off");
  assert.ok(!log.read().some((line) => line.startsWith("requestPermission")));
});

test("Include app text reads the tree of the captured app and formats it", async (t) => {
  const spawned = { count: 0 };
  const log = helperLog();
  const front = { app: { name: "Preview", bundleId: "com.apple.Preview", pid: 77 }, window: { windowId: 555, title: "chart.png" } };
  const controller = captureController({ FAKE_FRONT: JSON.stringify(front), FAKE_AX: "1", FAKE_LOG: log.file }, spawned);
  t.after(() => controller.dispose());
  const result = await controller.captureFrontmostWindow({ includeAppText: true });
  assert.equal(result.ok, true);
  assert.ok(result.ok && typeof result.appText === "string");
  const text = (result as { appText: string }).appText;
  assert.ok(text.includes('- window "chart.png"'));
  assert.ok(text.includes('  - button "Zoom In"'), "children are indented by depth");
  assert.ok(text.includes("- static text: 42 items selected"), "a valueless title falls back to the value");
  assert.ok(!text.includes("toolbar"), "elements without words add no line");
  const appStateCall = log.read().find((line) => line.startsWith("getAppState"));
  assert.ok(appStateCall?.includes('"app":"pid:77"'), "the tree is read for the captured process");
  assert.ok(appStateCall?.includes('"screenshot":false'), "the walk never takes a second screenshot");
  assert.ok(!log.read().some((line) => line.startsWith("requestPermission")), "granted means never prompting");
});

test("Accessibility is asked only when Include app text finds it missing; the image still arrives", async (t) => {
  const spawned = { count: 0 };
  const log = helperLog();
  const front = { app: { name: "Preview", bundleId: "com.apple.Preview", pid: 77 }, window: { windowId: 555, title: "chart.png" } };
  const controller = captureController({ FAKE_FRONT: JSON.stringify(front), FAKE_AX: "0", FAKE_LOG: log.file }, spawned);
  t.after(() => controller.dispose());
  const result = await controller.captureFrontmostWindow({ includeAppText: true });
  assert.equal(result.ok, true, "the capture the user asked for still succeeds");
  assert.ok(result.ok && result.appText === undefined, "no text until the permission is granted");
  const calls = log.read();
  const prompt = calls.find((line) => line.startsWith("requestPermission"));
  assert.ok(prompt?.includes('"kind":"accessibility"'), "Accessibility is requested only at that moment");
  assert.ok(!calls.some((line) => line.startsWith("getAppState")), "the tree is not read while ungranted");
});

test("a failing accessibility walk never costs the image", async (t) => {
  const spawned = { count: 0 };
  const log = helperLog();
  const front = { app: { name: "Preview", bundleId: "com.apple.Preview", pid: 77 }, window: { windowId: 555, title: "chart.png" } };
  const controller = captureController({ FAKE_FRONT: JSON.stringify(front), FAKE_AX: "1", FAKE_AX_FAIL: "1", FAKE_LOG: log.file }, spawned);
  t.after(() => controller.dispose());
  const result = await controller.captureFrontmostWindow({ includeAppText: true });
  assert.equal(result.ok, true);
  assert.ok(result.ok && result.appText === undefined);
  assert.ok(result.ok && result.data === "QUJD");
});

test("the window text is capped and says so", async (t) => {
  const spawned = { count: 0 };
  const log = helperLog();
  const front = { app: { name: "Preview", bundleId: "com.apple.Preview", pid: 77 }, window: { windowId: 555, title: "chart.png" } };
  const controller = captureController({ FAKE_FRONT: JSON.stringify(front), FAKE_AX: "1", FAKE_AX_BIG: "1", FAKE_LOG: log.file }, spawned);
  t.after(() => controller.dispose());
  const result = await controller.captureFrontmostWindow({ includeAppText: true });
  assert.ok(result.ok && typeof result.appText === "string");
  const text = (result as { appText: string }).appText;
  assert.ok(text.length <= 20_000 + "… text truncated".length + 1);
  assert.ok(text.endsWith("… text truncated"));
});

test("formatAppshotAppText indents, clips fields and skips wordless elements", () => {
  assert.equal(formatAppshotAppText([{ depth: 0, role: "group" }]), "");
  assert.equal(
    formatAppshotAppText([
      { depth: 0, role: "window", title: "Doc" },
      { depth: 1, role: "button", title: 'a "b"' },
    ]),
    '- window "Doc"\n  - button "a \'b\'"',
  );
  const capped = formatAppshotAppText(
    Array.from({ length: 400 }, (_, index) => ({ depth: 0, role: "text", title: "t".repeat(100) + index })),
    500,
  );
  assert.ok(capped.endsWith("… text truncated"));
  assert.ok(capped.length <= 500 + "… text truncated".length + 1);
});

test("Main only asks the capture for text while the setting is on, and delivers it", async () => {
  const target = fakeWindow();
  const asked: Array<{ includeAppText?: boolean } | undefined> = [];
  const appshots = createDesktopAppshots({
    platform: "darwin",
    globalShortcut: fakeShortcuts(),
    screenAccessStatus: () => "granted",
    captureFrontmostWindow: async (options) => {
      asked.push(options);
      return {
        ok: true,
        app: "Preview",
        mimeType: "image/jpeg",
        data: "AAAA",
        width: 10,
        height: 8,
        ...(options?.includeAppText ? { appText: '- window "chart.png"' } : {}),
      };
    },
    targetWindow: () => target.window,
    channel: PlatformChannels.AppshotDelivered,
    logger,
    now: () => 1_700_000_000_000,
  });
  await appshots.trigger();
  assert.deepEqual(asked[0], undefined, "off by default: the capture is asked exactly as before");
  assert.ok(target.sent[0] && appshotDeliverySchema.safeParse(target.sent[0].payload).success);
  assert.equal(target.sent[0] && "appText" in target.sent[0].payload, false);
  appshots.applySettings({ enabled: true, includeAppText: true });
  await appshots.trigger();
  assert.deepEqual(asked[1], { includeAppText: true });
  const withText = target.sent[1]?.payload;
  assert.ok(withText && appshotDeliverySchema.safeParse(withText).success);
  assert.deepEqual(
    withText && { ok: withText.ok, appText: withText.ok ? withText.appText : undefined },
    { ok: true, appText: '- window "chart.png"' },
  );
});
