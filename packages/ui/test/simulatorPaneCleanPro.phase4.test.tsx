// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/simulatorPaneCleanPro.phase4.test.tsx
// specs/clean-pro-ui.md phase 4b: icon toolbar with named verbs, shared Select, segmented controls whose selected
// segment is the value read back from the device, and the command palette entries that act through the visible pane.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import type { SimulatorControlRequest } from "@orvlet/shared/simulator-controls";
import type { SimulatorToolsState } from "@orvlet/shared/simulator-tools";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { DeviceScreenSidePane } from "../src/app-shell/DeviceScreenSidePane.js";
import { hasSimulatorCommandTarget, runSimulatorCommand, SIMULATOR_COMMANDS } from "../src/lib/simulatorCommandBridge.js";
import { createQuickPickCommands } from "../src/quickpick/quickPickCommands.js";

const A = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
(testDom.window.HTMLElement.prototype as { scrollIntoView?: () => void }).scrollIntoView = () => undefined;
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => null, setItem: () => undefined },
});
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

function harness() {
  const requests: SimulatorControlRequest[] = [];
  const device = { appearance: "light" as "light" | "dark", permission: "ask" as "allowed" | "denied" | "ask" };
  const tools = (bundleId?: string): SimulatorToolsState => ({
    appearance: device.appearance,
    textSize: "large",
    apps: [{ bundleId: "com.apple.mobilesafari", name: "Safari" }],
    permissions: { photos: device.permission },
    bundleId: bundleId ?? null,
  });
  const platform = {
    startMobileDeviceScreenStream: async () => ({ ok: true as const, width: 390, height: 844, inputAvailable: true }),
    stopMobileDeviceScreenStream: async () => undefined,
    onMobileDeviceScreenStreamEvent: () => () => undefined,
    sendMobileDeviceScreenInput: async () => ({ ok: true as const }),
    simulatorControls: {
      menu: async () => ({ ok: true as const, devices: [{ udid: A, name: "iPhone 16 Pro", osVersion: "iOS 18.2", state: "booted" as const }] }),
      control: async (request: SimulatorControlRequest) => {
        requests.push(request);
        if (request.kind === "tools-appearance") device.appearance = request.value;
        if (request.kind === "tools-permission") device.permission = request.action === "grant" ? "allowed" : request.action === "revoke" ? "denied" : "ask";
        if (request.kind.startsWith("tools-")) return { ok: true as const, tools: tools("bundleId" in request ? request.bundleId : undefined) };
        return { ok: true as const };
      },
    },
  } as unknown as IPlatformService;
  const tab = { id: "screen-1", type: "device-screen" as const, ownerTaskId: "task-1", workspaceKey: "/work/app", platform: "ios" as const, deviceId: A, deviceName: "iPhone 16 Pro" };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = (shown: boolean) => root.render(
    <PlatformProvider platform={platform}>
      <OrvletIntlProvider>
        <DeviceScreenSidePane tab={tab} visible={shown} workspacePath="/work/app" />
      </OrvletIntlProvider>
    </PlatformProvider>,
  );
  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid=${id}]`);
  return { requests, container, root, render, q, click: (id: string) => act(async () => { q(id)!.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })); }) };
}

test("frequent actions are labeled buttons, the rest a labeled More menu; the device state never truncates; no native select", async () => {
  const h = harness();
  try {
    await act(async () => h.render(true));
    await flush();
    assert.equal(h.container.querySelectorAll("select").length, 0, "the shared Select replaces every native select");
    for (const [id, text] of [["simulator-button-home", "Home"], ["simulator-button-lock", "Lock"], ["simulator-screenshot", "Screenshot"], ["simulator-record", "Record"]] as const) {
      assert.equal((h.q(id)!.textContent ?? "").trim(), text, `${id} shows its label`);
    }
    assert.equal((h.q("simulator-more")!.textContent ?? "").trim(), "", "More is the overflow icon");
    assert.equal(h.q("simulator-more")!.getAttribute("aria-label"), "More");
    assert.equal(h.q("simulator-buttons")!.className.includes("grid-cols-"), true, "the labeled buttons sit in an even grid, never a ragged wrap");
    // The selected device's state is its own element, outside the truncating name.
    assert.equal((h.q("simulator-menu-state")!.textContent ?? "").trim(), "Booted");
    assert.match((h.q("simulator-menu-name")!.textContent ?? ""), /iPhone 16 Pro · iOS 18\.2/u);
    assert.ok(h.q("simulator-menu-name")!.className.includes("truncate") && !h.q("simulator-menu-state")!.className.includes("truncate"));
    await act(async () => h.q("simulator-more")!.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    const labels = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => (item.textContent ?? "").trim());
    assert.deepEqual(labels, ["Volume up", "Volume down", "Rotate left", "Rotate right", "Choose folder", "Other devices"], "every other tool is a labeled menu item");
  } finally {
    await act(async () => h.root.unmount());
  }
});

test("the Tools drawer shows the device's read-back value as the control state", async () => {
  const h = harness();
  try {
    await act(async () => h.render(true));
    await flush();
    await h.click("simulator-tools-toggle");
    await flush();
    assert.equal(h.q("simulator-tools-appearance-light")!.getAttribute("data-state"), "on", "light read from the device");
    assert.equal(h.q("simulator-tools-appearance-dark")!.getAttribute("data-state"), "off");
    assert.doesNotMatch(h.container.textContent ?? "", /Read from the device/u, "no read-back sentence next to the controls");
    await h.click("simulator-tools-appearance-dark");
    await flush();
    assert.deepEqual(h.requests.filter((request) => request.kind === "tools-appearance"), [{ kind: "tools-appearance", udid: A, value: "dark" }]);
    assert.equal(h.q("simulator-tools-appearance-dark")!.getAttribute("data-state"), "on", "dark is selected because the device reported dark");
    assert.match((h.q("simulator-tools-text-size-select")!.textContent ?? "").trim(), /large/u);
  } finally {
    await act(async () => h.root.unmount());
  }
});

test("palette device commands act through the visible pane and stop when it is hidden", async () => {
  const h = harness();
  try {
    await act(async () => h.render(true));
    await flush();
    assert.equal(hasSimulatorCommandTarget(), true);
    await act(async () => runSimulatorCommand("home"));
    await act(async () => runSimulatorCommand("rotate_left"));
    await act(async () => runSimulatorCommand("screenshot"));
    await flush();
    assert.deepEqual(h.requests.map((request) => request.kind), ["button", "rotate", "screenshot"]);
    assert.deepEqual(h.requests[0], { kind: "button", udid: A, button: "home" });
    await act(async () => h.render(false));
    await flush();
    assert.equal(hasSimulatorCommandTarget(), false, "a hidden pane is no palette target");
  } finally {
    await act(async () => h.root.unmount());
  }
});

test("every device action is a labeled palette command only while a pane is the target", () => {
  const base = { allowOpenWorkspace: true, isSidebarVisible: true, shortcuts: {} } as const;
  const handlers = { createTask: () => undefined, openWorkspace: () => undefined, openSettings: () => undefined, openSkillsSettings: () => undefined, openMcpSettings: () => undefined, switchTheme: () => undefined, openFeedback: () => undefined, exportLogs: () => undefined, openProductDocs: () => undefined, toggleSidebar: () => undefined, toggleTerminal: () => undefined, togglePreview: () => undefined, openTerminalTab: () => undefined } as never;
  const without = createQuickPickCommands({ ...base, handlers } as never);
  assert.equal(without.some((command) => command.id.startsWith("simulator-")), false);
  const ran: string[] = [];
  const withPane = createQuickPickCommands({ ...base, handlers: { ...(handlers as object), runSimulatorCommand: (command: string) => ran.push(command) } } as never);
  const entries = withPane.filter((command) => command.id.startsWith("simulator-"));
  assert.equal(entries.length, SIMULATOR_COMMANDS.length);
  for (const entry of entries) void entry.run();
  assert.deepEqual(ran, [...SIMULATOR_COMMANDS]);
});

test("every side pane action is a labeled palette command while a pane is the target", () => {
  const base = { allowOpenWorkspace: true, isSidebarVisible: true, shortcuts: {} } as const;
  const handlers = { createTask: () => undefined, openWorkspace: () => undefined, openSettings: () => undefined, openSkillsSettings: () => undefined, openMcpSettings: () => undefined, switchTheme: () => undefined, openFeedback: () => undefined, exportLogs: () => undefined, openProductDocs: () => undefined, toggleSidebar: () => undefined, toggleTerminal: () => undefined, togglePreview: () => undefined, openTerminalTab: () => undefined } as never;
  assert.equal(createQuickPickCommands({ ...base, handlers } as never).some((command) => command.id.startsWith("side-pane-")), false);
  const ran: string[] = [];
  const entries = createQuickPickCommands({ ...base, handlers: { ...(handlers as object), runSidePaneCommand: (command: string) => ran.push(command) } } as never).filter((command) => command.id.startsWith("side-pane-"));
  assert.deepEqual(entries.map((entry) => entry.titleId), ["quickPick.command.sidePane.open-surface", "quickPick.command.sidePane.tab-overview", "quickPick.command.sidePane.split-right", "quickPick.command.sidePane.split-down"]);
  for (const entry of entries) void entry.run();
  assert.deepEqual(ran, ["open-surface", "tab-overview", "split-right", "split-down"]);
});

test("a focused side pane tab shows no tooltip (hover only), so nothing floats over the content", async () => {
  const { SidePaneTabTitleTooltip } = await import("../src/app-shell/SidePaneTabTitleTooltip.js");
  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SidePaneTabTitleTooltip isDragging={false} title="Review"><button data-testid="tab">Review</button></SidePaneTabTitleTooltip>));
    const tab = host.querySelector<HTMLElement>('[data-testid="tab"]')!;
    await act(async () => { tab.focus(); tab.dispatchEvent(new testDom.window.FocusEvent("focusin", { bubbles: true })); });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    assert.equal(testDom.window.document.querySelector('[role="tooltip"]'), null, "focus alone opens no tooltip");
  } finally {
    await act(async () => root.unmount());
  }
});
