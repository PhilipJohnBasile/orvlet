// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/deviceScreenSidePane.test.ts
// specs/device-tools.md: the device screen tab (open, dedupe, replace, task scope) and the prompts.
import assert from "node:assert/strict";
import test from "node:test";
import {
  deviceScreenSidePaneTabId,
  getVisibleSidePaneTabs,
  openDeviceScreenSidePane,
} from "../src/lib/workspaceSidePane.ts";
import { describePermissionRequest } from "../src/lib/permissionPresentation.ts";
import { SIDE_PANE_TAB_KINDS } from "../src/lib/sidePaneRegions.ts";

const UDID = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const base = { workspacePath: "/work/app", workspaceIdentity: "ws-1", rootSessionId: "task-1" };

test("a device screen tab is opened once per device and task, and a list choice replaces the list", () => {
  const list = openDeviceScreenSidePane(null, base);
  assert.equal(list.tabs.length, 1);
  const listTab = list.tabs[0]!;
  assert.equal(listTab.type, "device-screen");
  assert.equal(listTab.id, deviceScreenSidePaneTabId(base));

  const device = { platform: "ios" as const, id: UDID, name: "iPhone SE" };
  const chosen = openDeviceScreenSidePane(list, { ...base, device, replaceTabId: listTab.id });
  assert.equal(chosen.tabs.length, 1, "the list tab is replaced in place");
  assert.equal(chosen.activeTabId, deviceScreenSidePaneTabId({ ...base, device }));
  const tab = chosen.tabs[0]!;
  assert.ok(tab.type === "device-screen" && tab.deviceId === UDID && tab.deviceName === "iPhone SE");

  const again = openDeviceScreenSidePane(chosen, { ...base, device });
  assert.equal(again.tabs.length, 1, "no duplicate for the same device");
  // Workspace identity decides the key: the same path with another identity is another tab.
  assert.notEqual(deviceScreenSidePaneTabId({ ...base, device }), deviceScreenSidePaneTabId({ ...base, workspaceIdentity: "ws-2", device }));
});

test("device screen tabs belong to their task", () => {
  const state = openDeviceScreenSidePane(null, { ...base, device: { platform: "android", id: "emulator-5554", name: "Pixel 8" } });
  assert.equal(getVisibleSidePaneTabs(state.tabs, { workspaceKey: "ws-1", ownerTaskId: "task-1" }).length, 1);
  assert.equal(getVisibleSidePaneTabs(state.tabs, { workspaceKey: "ws-1", ownerTaskId: "task-2" }).length, 0);
  assert.ok((SIDE_PANE_TAB_KINDS as readonly string[]).includes("device-screen"));
});

test("device prompts name the device and the action", () => {
  const tap = describePermissionRequest({ toolName: "IosSimulator", input: { action: "tap", device: UDID, x: 10, y: 20 } });
  assert.equal(tap.category, "mobileDevice");
  assert.equal(tap.title.id, "permission.title.iosSimulator");
  assert.deepEqual(tap.action, { id: "permission.action.mobileDevice.tap", values: { x: "10", y: "20", toX: "?", toY: "?" } });
  assert.equal(tap.device, UDID);
  const install = describePermissionRequest({
    toolName: "AndroidEmulator",
    input: { action: "install", device: "emulator-5554", app_path: "/build/app.apk" },
  });
  assert.deepEqual(
    install.targets.map((target) => target.value),
    ["emulator-5554", "/build/app.apk"],
  );
  const boot = describePermissionRequest({ toolName: "AndroidEmulator", input: { action: "boot", avd: "Pixel_8" } });
  assert.equal(boot.device, "Pixel_8");
});
