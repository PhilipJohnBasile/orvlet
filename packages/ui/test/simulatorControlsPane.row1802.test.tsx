// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/simulatorControlsPane.row1802.test.tsx
// specs/ios-simulator-stream.md "Device controls and capture": the pane with a fake platform.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import type { SimulatorControlRequest } from "@orvlet/shared/simulator-controls";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { DeviceScreenSidePane } from "../src/app-shell/DeviceScreenSidePane.js";
import { setSimulatorAgentActivity } from "../src/lib/simulatorAgentActivity.js";
import { useDeviceScreenBridgeStore } from "../src/lib/deviceScreenBridge.js";

const A = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const B = "11111111-2222-3333-4444-555555555555";
const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value) },
});
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

// JSDOM has no layout: Radix Select scrolls the selected option into view when it opens.
(testDom.window.HTMLElement.prototype as { scrollIntoView?: () => void }).scrollIntoView = () => undefined;
// Radix Select: open the combobox from the keyboard, then read or press the options it renders in the document.
const openSelect = (element: HTMLElement) => act(async () => {
  element.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
});
const selectOptions = () => [...testDom.window.document.querySelectorAll<HTMLElement>("[role=option]")];
const chooseOption = (label: string) => act(async () => {
  const option = selectOptions().find((entry) => (entry.textContent ?? "").trim() === label);
  assert.ok(option, `option ${label}`);
  option.click();
});
/** Opens the labeled More menu (volume, rotation, folder, detach) and presses one of its items. */
const pressMore = async (q: (id: string) => HTMLElement | null, id: string) => {
  await openSelect(q("simulator-more")!);
  await act(async () => testDom.window.document.querySelector<HTMLElement>(`[data-testid=${id}]`)!.click());
};
const triggerText = (element: HTMLElement | null) => (element?.textContent ?? "").trim();

function harness(extra: Partial<{ failButtons: boolean }> = {}) {
  const requests: SimulatorControlRequest[] = [];
  let streamId = "";
  let frameListener: ((event: unknown) => void) | undefined;
  const platform = {
    startMobileDeviceScreenStream: async (request: { streamId: string }) => { streamId = request.streamId; return ({ ok: true as const, width: 390, height: 844, inputAvailable: true }); },
    stopMobileDeviceScreenStream: async () => undefined,
    onMobileDeviceScreenStreamEvent: (callback: (event: unknown) => void) => { frameListener = callback; return () => undefined; },
    sendMobileDeviceScreenInput: async () => ({ ok: true as const }),
    selectDirectory: async () => "/Users/me/Shots",
    simulatorControls: {
      menu: async () => ({
        ok: true as const,
        devices: [
          { udid: A, name: "iPhone 16 Pro", osVersion: "iOS 18.2", state: "booted" as const },
          { udid: B, name: "iPhone 16", osVersion: "iOS 18.2", state: "shutdown" as const },
        ],
      }),
      control: async (request: SimulatorControlRequest) => {
        requests.push(request);
        if (request.kind === "button" && extra.failButtons) return { ok: false as const, code: "button_failed", message: "Hardware buttons are not available." };
        if (request.kind === "screenshot") return { ok: true as const, path: "/work/app/.orvlet/simulator-captures/shot.png" };
        if (request.kind === "record-start" || request.kind === "record-stop") return { ok: true as const, path: "/Users/me/Shots/rec.mov" };
        return { ok: true as const };
      },
    },
  } as unknown as IPlatformService;
  const tab = { id: "screen-1", type: "device-screen" as const, ownerTaskId: "task-1", workspaceKey: "/work/app", platform: "ios" as const, deviceId: A, deviceName: "iPhone 16 Pro" };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let detached = 0;
  const render = (withDetach = true) => root.render(
    <PlatformProvider platform={platform}>
      <OrvletIntlProvider>
        <DeviceScreenSidePane tab={tab} visible workspacePath="/work/app" {...(withDetach ? { onDetach: () => { detached += 1; } } : {})} />
      </OrvletIntlProvider>
    </PlatformProvider>,
  );
  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid=${id}]`);
  const click = (id: string) => act(async () => { q(id)!.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })); });
  return { requests, container, root, render, q, click, detached: () => detached, frame: (sequence: number, data: string) => frameListener?.({ type: "frame", frame: { streamId, sequence, mimeType: "image/jpeg", data, width: 390, height: 844, capturedAt: sequence } }) };
}

test("buttons, rotation, capture, folder choice, detach and the device menu", async () => {
  const h = harness();
  try {
    await act(async () => h.render());
    await flush();
    for (const [id, expected] of [
      ["simulator-button-home", { kind: "button", udid: A, button: "home" }],
      ["simulator-button-lock", { kind: "button", udid: A, button: "lock" }],
      ["simulator-button-volume_up", { kind: "button", udid: A, button: "volume_up" }],
      ["simulator-button-volume_down", { kind: "button", udid: A, button: "volume_down" }],
      ["simulator-rotate-left", { kind: "rotate", udid: A, direction: "left" }],
      ["simulator-rotate-right", { kind: "rotate", udid: A, direction: "right" }],
    ] as const) {
      if (h.q(id)) await h.click(id);
      else await pressMore(h.q, id);
      await flush();
      assert.deepEqual(h.requests.at(-1), expected);
    }
    await h.click("simulator-screenshot");
    await flush();
    assert.deepEqual(h.requests.at(-1), { kind: "screenshot", udid: A, workspacePath: "/work/app" });
    assert.match(h.q("simulator-saved")!.textContent!, /shot\.png/u);
    assert.match(h.q("simulator-save-location")!.textContent!, /inside the workspace/u);

    await pressMore(h.q, "simulator-folder");
    await flush();
    assert.match(h.q("simulator-save-location")!.textContent!, /\/Users\/me\/Shots/u);
    await h.click("simulator-record");
    await flush();
    assert.deepEqual(h.requests.at(-1), { kind: "record-start", udid: A, workspacePath: "/work/app", folder: "/Users/me/Shots" });
    assert.ok(h.q("simulator-recording-badge"));
    await h.click("simulator-record");
    await flush();
    assert.deepEqual(h.requests.at(-1), { kind: "record-stop", udid: A });
    assert.equal(h.q("simulator-recording-badge"), null);
    assert.match(h.q("simulator-saved")!.textContent!, /rec\.mov/u);

    await pressMore(h.q, "simulator-detach");
    assert.equal(h.detached(), 1);

    const menu = h.q("simulator-menu")!;
    assert.equal(menu.tagName, "BUTTON", "the shared Select, not a native select");
    await openSelect(menu);
    const options = selectOptions().map((option) => [(option.textContent ?? "").trim(), option.getAttribute("aria-disabled") === "true"]);
    assert.deepEqual(options, [["iPhone 16 Pro · iOS 18.2 · Booted", false], ["iPhone 16 · iOS 18.2 · Shut down", true]]);
  } finally {
    await act(async () => h.root.unmount());
  }
});

test("Cmd+S and Cmd+R act inside the pane; a failed button shows its reason", async () => {
  const h = harness({ failButtons: true });
  try {
    await act(async () => h.render(false));
    await flush();
    assert.equal(h.q("simulator-detach"), null, "no Detach in a pane that already is detached");
    const pane = h.q("device-screen-viewer")!;
    const key = (k: string) => act(async () => {
      pane.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: k, metaKey: true, bubbles: true, cancelable: true }));
    });
    await key("s");
    await flush();
    assert.equal(h.requests.at(-1)?.kind, "screenshot");
    await key("r");
    await flush();
    assert.equal(h.requests.at(-1)?.kind, "record-start");
    await key("r");
    await flush();
    assert.equal(h.requests.at(-1)?.kind, "record-stop");
    await h.click("simulator-button-home");
    await flush();
    assert.match(h.q("simulator-error")!.textContent!, /Hardware buttons are not available/u);
  } finally {
    await act(async () => h.root.unmount());
  }
});

test("display settings limit the frame rate and persist; the badge follows the agent's running call", async () => {
  const h = harness();
  try {
    await act(async () => h.render());
    await flush();
    assert.equal(h.q("simulator-agent-badge"), null);
    await act(async () => setSimulatorAgentActivity("task-1", [{ toolName: "IosSimulator", status: "running", input: { action: "tap", device: A } }]));
    assert.ok(h.q("simulator-agent-badge"));
    await act(async () => setSimulatorAgentActivity("task-1", [{ toolName: "IosSimulator", status: "success", input: { device: A } }]));
    assert.equal(h.q("simulator-agent-badge"), null);

    const rate = h.q("simulator-frame-rate")!;
    const resolution = h.q("simulator-resolution")!;
    assert.equal(triggerText(rate), "15 fps");
    assert.equal(triggerText(resolution), "1280 px");
    await openSelect(rate);
    await chooseOption("5 fps");
    await openSelect(resolution);
    await chooseOption("640 px");
    assert.deepEqual(JSON.parse(globalThis.localStorage.getItem("orvlet.simulatorPane.display")!), { frameRate: 5, resolution: 640 });
  } finally {
    await act(async () => h.root.unmount());
    useDeviceScreenBridgeStore.setState({ pendingRequest: null });
  }
});

test("re-selecting the device the pane already shows requests nothing", async () => {
  const h = harness();
  try {
    await act(async () => h.render());
    await flush();
    // The device already shown is not re-requested.
    await openSelect(h.q("simulator-menu")!);
    await chooseOption("iPhone 16 Pro · iOS 18.2 · Booted");
    assert.equal(useDeviceScreenBridgeStore.getState().pendingRequest, null);
  } finally {
    await act(async () => h.root.unmount());
  }
});

test("a lower frame rate shows the first frame at once and only the newest later frame when due", async () => {
  const h = harness();
  storage.set("orvlet.simulatorPane.display", JSON.stringify({ frameRate: 5, resolution: 960 }));
  try {
    await act(async () => h.render());
    await flush();
    assert.equal(triggerText(h.q("simulator-frame-rate")), "5 fps");
    assert.equal(triggerText(h.q("simulator-resolution")), "960 px");
    await act(async () => { h.frame(1, "Zmlyc3Q="); h.frame(2, "c2Vjb25k"); h.frame(3, "dGhpcmQ="); });
    assert.match((h.q("device-screen-image") as HTMLImageElement).src, /Zmlyc3Q=/u, "the second and third frames came too soon");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 260)); });
    assert.match((h.q("device-screen-image") as HTMLImageElement).src, /dGhpcmQ=/u, "only the newest pending frame is shown");
  } finally {
    storage.clear();
    await act(async () => h.root.unmount());
  }
});
