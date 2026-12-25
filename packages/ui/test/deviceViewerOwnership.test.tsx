import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import type { MobileDeviceScreenStreamEvent, MobileDeviceScreenStreamStartRequest } from "@orvlet/shared/mobile-devices";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { DeviceScreenSidePane } from "../src/app-shell/DeviceScreenSidePane.js";
import type { DeviceScreenSidePaneTab } from "../src/lib/workspaceSidePane.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}
const container = () => testDom.window.document.getElementById("root")!;
const tabFor = (platform: "android" | "ios" | "vnc", deviceId: string): DeviceScreenSidePaneTab => ({
  id: "same-region", type: "device-screen", ownerTaskId: "task", workspaceKey: "workspace", platform, deviceId, deviceName: deviceId,
});
const frame = { ok: true as const, mimeType: "image/png" as const, data: "aW1hZ2U=" };
const inputFailure = { ok: false as const, code: "input_failed" as const, message: "old input failed" };
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
function renderPane(root: ReturnType<typeof createRoot>, platform: IPlatformService, tab: DeviceScreenSidePaneTab, visible = true) {
  root.render(<PlatformProvider platform={platform}><OrvletIntlProvider>
    <DeviceScreenSidePane tab={tab} visible={visible} workspacePath="/same/path" workspaceIdentity=" remote:a " />
  </OrvletIntlProvider></PlatformProvider>);
}
function pointElement(element: HTMLImageElement | HTMLCanvasElement) {
  Object.defineProperty(element, "getBoundingClientRect", { configurable: true, value: () => ({ left: 0, top: 0, width: 100, height: 100 }) });
  if (element instanceof testDom.window.HTMLImageElement) Object.defineProperties(element, { naturalWidth: { configurable: true, value: 100 }, naturalHeight: { configurable: true, value: 100 } });
}
function pointer(element: Element, type: string) {
  element.dispatchEvent(new testDom.window.MouseEvent(type, { bubbles: true, button: 0, clientX: 40, clientY: 50 }));
}

test("Android pane disables keys while paused and drops an input reply across hide/show", async () => {
  const pending = deferred<typeof inputFailure>();
  const inputs: unknown[] = [];
  const platform = { captureMobileDeviceScreen: async () => frame,
    sendMobileDeviceScreenInput: async (request: unknown) => { inputs.push(request); return pending.promise; } } as unknown as IPlatformService;
  const root = createRoot(container()), tab = tabFor("android", "emulator-1");
  try {
    await act(async () => renderPane(root, platform, tab));
    await flush();
    const home = () => [...container().querySelectorAll("button")].find(button => button.textContent === "Home")!;
    await act(async () => home().click());
    assert.equal(inputs.length, 1);
    await act(async () => renderPane(root, platform, tab, false));
    assert.equal(home().disabled, true, "a paused pane cannot send a key");
    await act(async () => renderPane(root, platform, tab));
    await flush();
    await act(async () => pending.resolve(inputFailure));
    assert.doesNotMatch(container().textContent ?? "", /old input failed/u);
  } finally { await act(async () => root.unmount()); }
});

test("Android retarget clears the old image and partial pointer gesture before a new capture", async () => {
  const next = deferred<typeof frame>();
  const inputs: unknown[] = [];
  const platform = { captureMobileDeviceScreen: async ({ deviceId }: { deviceId: string }) => deviceId === "emulator-1" ? frame : next.promise,
    sendMobileDeviceScreenInput: async (request: unknown) => { inputs.push(request); return { ok: true }; } } as unknown as IPlatformService;
  const root = createRoot(container());
  try {
    await act(async () => renderPane(root, platform, tabFor("android", "emulator-1")));
    await flush();
    const image = container().querySelector<HTMLImageElement>("[data-testid=device-screen-image]")!;
    pointElement(image);
    await act(async () => pointer(image, "pointerdown"));
    await act(async () => renderPane(root, platform, tabFor("android", "emulator-2")));
    assert.equal(container().querySelector("[data-testid=device-screen-image]") === null, true, "old frame is not an input surface for the replacement");
    await act(async () => next.resolve(frame));
    const replacement = container().querySelector<HTMLImageElement>("[data-testid=device-screen-image]")!;
    pointElement(replacement);
    await act(async () => pointer(replacement, "pointerup"));
    assert.equal(inputs.length, 0, "a gesture started on another device is discarded");
  } finally { await act(async () => root.unmount()); }
});

test("iOS delayed input error cannot alter a replacement stream or leave a gesture across pause", async () => {
  const pending = deferred<typeof inputFailure>();
  const starts: MobileDeviceScreenStreamStartRequest[] = [], inputs: unknown[] = [];
  let onEvent: ((event: MobileDeviceScreenStreamEvent) => void) | undefined;
  const platform = {
    startMobileDeviceScreenStream: async (request: MobileDeviceScreenStreamStartRequest) => { starts.push(request); return { ok: true, inputAvailable: true }; },
    stopMobileDeviceScreenStream: async () => undefined,
    onMobileDeviceScreenStreamEvent: (callback: typeof onEvent) => { onEvent = callback; return () => { onEvent = undefined; }; },
    sendMobileDeviceScreenInput: async (request: unknown) => { inputs.push(request); return pending.promise; },
  } as unknown as IPlatformService;
  const root = createRoot(container()), tab = tabFor("ios", "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE");
  const sendFrame = () => onEvent?.({ type: "frame", frame: { streamId: starts.at(-1)!.streamId, sequence: 1, width: 100, height: 100, capturedAt: 1, data: "aW1hZ2U=", mimeType: "image/jpeg" } });
  try {
    await act(async () => renderPane(root, platform, tab));
    await act(async () => sendFrame());
    const image = container().querySelector<HTMLImageElement>("[data-testid=device-screen-image]")!;
    pointElement(image);
    await act(async () => { pointer(image, "pointerdown"); pointer(image, "pointerup"); });
    assert.equal(inputs.length, 1);
    await act(async () => pointer(image, "pointerdown"));
    await act(async () => renderPane(root, platform, tab, false));
    await act(async () => renderPane(root, platform, tab));
    await act(async () => sendFrame());
    const replacement = container().querySelector<HTMLImageElement>("[data-testid=device-screen-image]")!;
    pointElement(replacement);
    await act(async () => { pointer(replacement, "pointerup"); pending.resolve(inputFailure); });
    assert.equal(inputs.length, 1);
    assert.doesNotMatch(container().textContent ?? "", /old input failed/u);
  } finally { await act(async () => root.unmount()); }
});

test("iOS terminal stream error wins over a delayed successful start acknowledgement", async () => {
  const pending = deferred<{ ok: true; inputAvailable: true }>();
  let start: MobileDeviceScreenStreamStartRequest | undefined, onEvent: ((event: MobileDeviceScreenStreamEvent) => void) | undefined;
  const inputs: unknown[] = [];
  const platform = {
    startMobileDeviceScreenStream: async (request: MobileDeviceScreenStreamStartRequest) => { start = request; return pending.promise; },
    stopMobileDeviceScreenStream: async () => undefined,
    onMobileDeviceScreenStreamEvent: (callback: typeof onEvent) => { onEvent = callback; return () => {}; },
    sendMobileDeviceScreenInput: async (request: unknown) => { inputs.push(request); return { ok: true }; },
  } as unknown as IPlatformService;
  const root = createRoot(container());
  try {
    await act(async () => renderPane(root, platform, tabFor("ios", "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE")));
    await act(async () => {
      onEvent?.({ type: "frame", frame: { streamId: start!.streamId, sequence: 1, width: 100, height: 100, capturedAt: 1, data: "aW1hZ2U=", mimeType: "image/jpeg" } });
      onEvent?.({ type: "error", streamId: start!.streamId, code: "viewer_unavailable", message: "stream ended" });
      pending.resolve({ ok: true, inputAvailable: true });
    });
    const image = container().querySelector<HTMLImageElement>("[data-testid=device-screen-image]");
    if (image) {
      pointElement(image);
      await act(async () => { pointer(image, "pointerdown"); pointer(image, "pointerup"); });
    }
    assert.equal(inputs.length, 0);
    assert.match(container().textContent ?? "", /stream ended/u);
  } finally { await act(async () => root.unmount()); }
});

test("VNC rejection is visible and keeps the ordinary Reconnect action", async () => {
  const platform = { framebuffer: { connect: async () => { throw Error("connection transport ended"); } } } as unknown as IPlatformService;
  const root = createRoot(container());
  try {
    await act(async () => renderPane(root, platform, tabFor("vnc", "localhost:5900")));
    await flush();
    assert.match(container().querySelector('[role=alert]')?.textContent ?? "", /connection transport ended/u);
    assert.ok([...container().querySelectorAll("button")].some(button => button.textContent === "Reconnect"));
  } finally { await act(async () => root.unmount()); }
});

for (const pause of ["pane", "document", "unmount"] as const) test(`VNC ${pause} cancels queued input and releases held input before disconnection`, async () => {
  const pointers: unknown[] = [], keys: unknown[] = [], order: string[] = [], frames = new Map<number, FrameRequestCallback>();
  const visibility = Object.getOwnPropertyDescriptor(testDom.window.document, "visibilityState");
  let unmounted = false;
  const originalRequest = globalThis.requestAnimationFrame, originalCancel = globalThis.cancelAnimationFrame;
  let frameId = 0;
  globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
  globalThis.cancelAnimationFrame = id => { frames.delete(id); };
  const platform = { framebuffer: {
    connect: async () => ({ ok: true, sessionId: "session-1", name: "VNC", width: 100, height: 100 }),
    disconnect: async () => { order.push("disconnect"); }, refresh: async () => undefined, onEvent: () => () => {},
    pointer: (request: unknown) => { pointers.push(request); order.push("pointer"); }, key: (request: unknown) => { keys.push(request); order.push("key"); },
  } } as unknown as IPlatformService;
  const root = createRoot(container()), tab = tabFor("vnc", "localhost:5900");
  try {
    await act(async () => renderPane(root, platform, tab));
    const canvas = container().querySelector<HTMLCanvasElement>("canvas")!;
    pointElement(canvas);
    await act(async () => {
      pointer(canvas, "pointerdown");
      canvas.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { bubbles: true, key: "Shift", code: "ShiftLeft" }));
      pointer(canvas, "pointermove");
    });
    assert.equal(frames.size, 1);
    await act(async () => {
      if (pause === "pane") renderPane(root, platform, tab, false);
      else if (pause === "document") {
        Object.defineProperty(testDom.window.document, "visibilityState", { configurable: true, value: "hidden" });
        testDom.window.document.dispatchEvent(new testDom.window.Event("visibilitychange"));
      } else { root.unmount(); unmounted = true; }
    });
    assert.equal(frames.size, 0);
    assert.deepEqual(pointers, [{ sessionId: "session-1", x: 40, y: 50, buttons: 1 }, { sessionId: "session-1", x: 40, y: 50, buttons: 0 }]);
    assert.deepEqual(keys, [{ sessionId: "session-1", keysym: 0xffe1, down: true }, { sessionId: "session-1", keysym: 0xffe1, down: false }]);
    if (pause === "unmount") assert.deepEqual(order.slice(-3), ["pointer", "key", "disconnect"]);
    else {
      await act(async () => { pointer(canvas, "pointerdown"); pointer(canvas, "pointermove"); });
      assert.equal(frames.size, 0);
      assert.equal(pointers.length, 2);
    }
  } finally {
    if (!unmounted) await act(async () => root.unmount());
    if (visibility) Object.defineProperty(testDom.window.document, "visibilityState", visibility);
    else Reflect.deleteProperty(testDom.window.document, "visibilityState");
    globalThis.requestAnimationFrame = originalRequest; globalThis.cancelAnimationFrame = originalCancel;
  }
});
