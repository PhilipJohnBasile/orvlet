// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/simulatorLifecycleWiringRow1808.test.tsx
// specs/browser-pane-refresh-2026-10.md, row 1808: the window reports which session booted a simulator,
// when its pane is attached or detached and when its session is archived; Main owns the shutdown.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { IPlatformService, SimulatorLifecycleEvent } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { DeviceScreenSidePane } from "../src/app-shell/DeviceScreenSidePane.js";
import { useDeviceScreenOffers } from "../src/v4/useDeviceScreenOffers.js";
import { notifyTaskLifecycle, subscribeTaskLifecycle } from "../src/lib/taskLifecycleEvents.js";
import { reportDeviceScreenTabClosed, subscribeSimulatorArchiveReports } from "../src/lib/simulatorLifecycleReporter.js";

const udid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });

function platformWithReports() {
  const reports: SimulatorLifecycleEvent[] = [];
  const platform = {
    simulatorLifecycle: { report: async (event: SimulatorLifecycleEvent) => { reports.push(event); return true; } },
    startMobileDeviceScreenStream: async () => ({ ok: true as const, width: 390, height: 844, inputAvailable: true }),
    stopMobileDeviceScreenStream: async () => undefined,
    onMobileDeviceScreenStreamEvent: () => () => undefined,
    sendMobileDeviceScreenInput: async () => ({ ok: true as const }),
    openComputerUsePermissionSettings: async () => undefined,
  } as unknown as IPlatformService;
  return { platform, reports };
}

function toolRow(text: string, endedAt: number): ConversationRow {
  return {
    kind: "toolCall",
    toolCallId: `call-${endedAt}-${text.length}`,
    toolName: "IosSimulator",
    status: "success",
    input: { action: "boot", device: udid },
    inputText: JSON.stringify({ action: "boot", device: udid }),
    output: { text },
    endedAt,
  } as unknown as ConversationRow;
}

function Offers({ rows }: { rows: ConversationRow[] }) {
  useDeviceScreenOffers({ rows, enabled: true, workspacePath: "/work/app", rootSessionId: "session-1" });
  return null;
}

test("a boot the tool performed claims the simulator for its session; one that was already running is the user's", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const { platform, reports } = platformWithReports();
  try {
    const booted = toolRow(`Booted: iPhone 18 Pro.\nDevice: iPhone 18 Pro (${udid})`, Date.now());
    const already = toolRow(`Already running: iPhone 16.\nDevice: iPhone 16 (11111111-2222-3333-4444-555555555555)`, Date.now() + 1);
    const old = toolRow(`Booted: iPhone 15.\nDevice: iPhone 15 (22222222-2222-3333-4444-555555555555)`, Date.now() - 3_600_000);
    await act(async () => root.render(<PlatformProvider platform={platform}><Offers rows={[booted, already, old]} /></PlatformProvider>));
    await flush();
    assert.deepEqual(reports, [
      { kind: "booted", udid, sessionId: "session-1", workspaceKey: "/work/app", bootedByApp: true },
      { kind: "booted", udid: "11111111-2222-3333-4444-555555555555", sessionId: "session-1", workspaceKey: "/work/app", bootedByApp: false },
    ], "an hour-old boot from history claims nothing");
  } finally {
    await act(async () => root.unmount());
  }
});

test("showing an iOS pane attaches it; closing the tab detaches it; archiving the session reports it", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const { platform, reports } = platformWithReports();
  const tab = { id: "screen-1", type: "device-screen" as const, ownerTaskId: "session-1", workspaceKey: "/work/app", platform: "ios" as const, deviceId: udid, deviceName: "iPhone 18 Pro" };
  const render = (visible: boolean) => act(async () => root.render(
    <PlatformProvider platform={platform}><OrvletIntlProvider><DeviceScreenSidePane tab={tab} visible={visible} workspacePath="/work/app" /></OrvletIntlProvider></PlatformProvider>,
  ));
  try {
    await render(false);
    await flush();
    assert.deepEqual(reports, [], "a hidden pane is not attached");
    await render(true);
    await flush();
    assert.deepEqual(reports, [{ kind: "attached", udid, sessionId: "session-1" }]);

    reportDeviceScreenTabClosed(platform, tab, 123);
    reportDeviceScreenTabClosed(platform, { ...tab, platform: "android" as never }, 124);
    reportDeviceScreenTabClosed(platform, { type: "browser", ownerTaskId: "session-1" }, 125);
    await flush();
    assert.deepEqual(reports.slice(1), [{ kind: "detached", udid, sessionId: "session-1", at: 123 }], "only the iOS device pane detaches");

    const stop = subscribeSimulatorArchiveReports(platform, "/work/app", subscribeTaskLifecycle);
    notifyTaskLifecycle({ type: "archived", taskId: "session-1", workspaceKey: "/work/app" });
    notifyTaskLifecycle({ type: "deleted", taskId: "session-2", workspaceKey: "/work/app" });
    notifyTaskLifecycle({ type: "archived", taskId: "session-3", workspaceKey: "/other" });
    await flush();
    stop();
    notifyTaskLifecycle({ type: "archived", taskId: "session-4", workspaceKey: "/work/app" });
    await flush();
    assert.deepEqual(reports.slice(2), [
      { kind: "session-archived", sessionId: "session-1" },
      { kind: "session-archived", sessionId: "session-2" },
    ], "another workspace's task and events after unsubscribing are ignored");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a platform without simulator lifecycle reporting is left alone", async () => {
  reportDeviceScreenTabClosed(undefined, { type: "device-screen", platform: "ios", deviceId: udid, ownerTaskId: "s" });
  reportDeviceScreenTabClosed({} as IPlatformService, { type: "device-screen", platform: "ios", deviceId: udid, ownerTaskId: "s" });
});
