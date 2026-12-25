// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/iosSimulatorScreenPane.test.tsx
// specs/ios-simulator-stream.md: renderer lifecycle, newest-frame selection, tap routing and cleanup.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import type { MobileDeviceScreenStreamEvent, MobileDeviceScreenStreamStartRequest } from "@orvlet/shared/mobile-devices";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { DeviceScreenSidePane } from "../src/app-shell/DeviceScreenSidePane.js";

const deviceId = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

test("iOS pane starts only while visible, displays newest frames and routes taps through the active stream", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const starts: MobileDeviceScreenStreamStartRequest[] = [];
  const stops: string[] = [];
  const inputs: unknown[] = [];
  let onStreamEvent: ((event: MobileDeviceScreenStreamEvent) => void) | undefined;
  let unsubscribed = false;
  const platform = {
    startMobileDeviceScreenStream: async (request: MobileDeviceScreenStreamStartRequest) => {
      starts.push(request);
      return { ok: true as const, width: 390, height: 844, inputAvailable: true };
    },
    stopMobileDeviceScreenStream: async (streamId: string) => { stops.push(streamId); },
    onMobileDeviceScreenStreamEvent: (callback: (event: MobileDeviceScreenStreamEvent) => void) => {
      onStreamEvent = callback;
      return () => { unsubscribed = true; };
    },
    sendMobileDeviceScreenInput: async (request: unknown) => { inputs.push(request); return { ok: true as const }; },
    openComputerUsePermissionSettings: async () => undefined,
  } as unknown as IPlatformService;
  const tab = {
    id: "screen-1",
    type: "device-screen" as const,
    ownerTaskId: "task-1",
    workspaceKey: "/work/app",
    platform: "ios" as const,
    deviceId,
    deviceName: "iPhone 16",
  };
  const root = createRoot(container);
  const render = (visible: boolean) => root.render(
    <PlatformProvider platform={platform}>
      <OrvletIntlProvider>
        <DeviceScreenSidePane tab={tab} visible={visible} workspacePath="/work/app" />
      </OrvletIntlProvider>
    </PlatformProvider>,
  );

  try {
    await act(async () => render(true));
    await flush();
    assert.equal(starts.length, 1);
    const streamId = starts[0]!.streamId;
    assert.equal(starts[0]!.deviceId, deviceId);
    assert.ok(streamId);

    await act(async () => {
      onStreamEvent?.({
        type: "frame",
        frame: { streamId, sequence: 1, mimeType: "image/jpeg", data: "Zmlyc3Q=", width: 390, height: 844, capturedAt: 1 },
      });
      onStreamEvent?.({
        type: "frame",
        frame: { streamId, sequence: 2, mimeType: "image/jpeg", data: "c2Vjb25k", width: 390, height: 844, capturedAt: 2, targetFps: 15, cadenceReason: "battery-power" },
      });
    });
    const image = container.querySelector<HTMLImageElement>("[data-testid=device-screen-image]");
    assert.ok(image);
    assert.match(image.src, /c2Vjb25k/u, "the pane shows the newest frame");
    assert.match(container.textContent ?? "", /Target FPS 15 · Battery power/u);
    Object.defineProperties(image, {
      naturalWidth: { configurable: true, value: 390 },
      naturalHeight: { configurable: true, value: 844 },
      getBoundingClientRect: {
        configurable: true,
        value: () => ({ x: 0, y: 0, left: 0, top: 0, right: 200, bottom: 400, width: 200, height: 400, toJSON: () => ({}) }),
      },
    });
    await act(async () => {
      image.dispatchEvent(new testDom.window.MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 100, clientY: 200 }));
      image.dispatchEvent(new testDom.window.MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 100, clientY: 200 }));
    });
    await flush();
    assert.equal(inputs.length, 1);
    assert.deepEqual(inputs[0], {
      platform: "ios",
      deviceId,
      streamId,
      frameSequence: 2,
      input: { kind: "tap", x: 195, y: 422 },
    });

    await act(async () => render(false));
    await flush();
    assert.deepEqual(stops, [streamId]);
    assert.equal(unsubscribed, true);
    assert.equal(starts.length, 1, "a hidden pane does not start a replacement stream");
  } finally {
    await act(async () => root.unmount());
  }
});

// specs/ios-simulator-stream.md, "View-only fallback".
function fallbackHarness(startResult: { ok: false; code: string; message: string } | { ok: true; width: number; height: number; inputAvailable: boolean }) {
  const captures: unknown[] = [];
  const inputs: unknown[] = [];
  let onStreamEvent: ((event: MobileDeviceScreenStreamEvent) => void) | undefined;
  const starts: MobileDeviceScreenStreamStartRequest[] = [];
  const platform = {
    startMobileDeviceScreenStream: async (request: MobileDeviceScreenStreamStartRequest) => {
      starts.push(request);
      return startResult;
    },
    stopMobileDeviceScreenStream: async () => undefined,
    onMobileDeviceScreenStreamEvent: (callback: (event: MobileDeviceScreenStreamEvent) => void) => {
      onStreamEvent = callback;
      return () => undefined;
    },
    captureMobileDeviceScreen: async (request: unknown) => {
      captures.push(request);
      return { ok: true as const, mimeType: "image/jpeg", data: "c2ltY3Rs", capturedAt: 1 };
    },
    sendMobileDeviceScreenInput: async (request: unknown) => { inputs.push(request); return { ok: true as const }; },
  } as unknown as IPlatformService;
  const tab = { id: "screen-2", type: "device-screen" as const, ownerTaskId: "task-1", workspaceKey: "/work/app", platform: "ios" as const, deviceId, deviceName: "iPhone 17e" };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = (visible: boolean) => root.render(
    <PlatformProvider platform={platform}>
      <OrvletIntlProvider>
        <DeviceScreenSidePane tab={tab} visible={visible} workspacePath="/work/app" />
      </OrvletIntlProvider>
    </PlatformProvider>,
  );
  return { captures, inputs, starts, container, root, render, emit: (event: MobileDeviceScreenStreamEvent) => onStreamEvent?.(event) };
}

test("a failed live start falls back to view-only simctl screenshots and says why", async () => {
  const h = fallbackHarness({ ok: false, code: "viewer_unavailable", message: "The iOS Simulator viewer helper is not installed." });
  try {
    await act(async () => h.render(true));
    await flush();
    await flush();
    assert.equal(h.starts.length, 1);
    assert.deepEqual(h.captures[0], { platform: "ios", deviceId }, "the fallback asks Main for one iOS screenshot");
    const notice = h.container.querySelector("[data-testid=device-screen-fallback]");
    assert.match(notice?.textContent ?? "", /Live view unavailable(?::| —) The iOS Simulator viewer helper is not installed\./u);
    assert.equal(h.container.querySelector("[role=alert]"), null, "a missing helper is a notice, not an error");
    const image = h.container.querySelector<HTMLImageElement>("[data-testid=device-screen-image]");
    assert.match(image?.src ?? "", /c2ltY3Rs/u, "the simctl screenshot is shown");
    await act(async () => {
      image!.dispatchEvent(new testDom.window.MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      image!.dispatchEvent(new testDom.window.MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    });
    assert.deepEqual(h.inputs, [], "screenshots are view-only");
    await act(async () => h.render(false));
    const capturesWhenHidden = h.captures.length;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
    assert.equal(h.captures.length, capturesWhenHidden, "no screenshots while the tab is hidden");
    assert.equal(h.starts.length, 1, "the stream is not retried while hidden");
  } finally {
    await act(async () => h.root.unmount());
  }
});

test("a stream that fails after starting falls back to screenshots without retrying the stream", async () => {
  const h = fallbackHarness({ ok: true, width: 390, height: 844, inputAvailable: false });
  try {
    await act(async () => h.render(true));
    await flush();
    assert.equal(h.captures.length, 0, "no screenshots while the live stream runs");
    const streamId = h.starts[0]!.streamId;
    await act(async () => h.emit({ type: "error", streamId, code: "viewer_exited", message: "The Simulator screen stream ended." }));
    await flush();
    await flush();
    assert.ok(h.captures.length >= 1, "screenshots start after the stream failed");
    assert.match(h.container.querySelector("[data-testid=device-screen-fallback]")?.textContent ?? "", /The Simulator screen stream ended\./u);
    assert.equal(h.starts.length, 1, "the stream is not restarted on its own");
  } finally {
    await act(async () => h.root.unmount());
  }
});
