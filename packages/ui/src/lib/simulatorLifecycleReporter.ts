// Reports iOS Simulator ownership events to Main (specs/browser-pane-refresh-2026-10.md, row 1808).
// The renderer knows which session booted a device (the tool call it displays), which pane was
// attached or detached and which session was archived; Main owns the simulator process and its
// shutdown. Failures are logged and never block the UI.
import { detectSimulatorBoot, type IPlatformService, type SimulatorLifecycleEvent } from "@orvlet/shared";
import { MOBILE_DEVICE_OFFER_MAX_AGE_MS } from "@orvlet/shared/mobile-devices";
import { logger } from "../logger.js";

export function reportSimulatorLifecycle(
  platform: Pick<IPlatformService, "simulatorLifecycle"> | null | undefined,
  event: SimulatorLifecycleEvent,
): void {
  const report = platform?.simulatorLifecycle?.report;
  if (!report) return;
  void report(event).catch((error: unknown) => logger.warn("[simulator] reporting a lifecycle event failed", error));
}

/**
 * The boot event for a finished tool call, or undefined. Only a call that ended within the offer
 * window counts, so history loaded from an earlier run never claims a simulator for this run.
 */
export function simulatorBootEventForToolCall(
  call: { toolName: string; status: string; input?: unknown; outputText?: string; endedAt?: number | string },
  scope: { sessionId: string; workspaceKey: string },
  now: number,
): SimulatorLifecycleEvent | undefined {
  const ended = typeof call.endedAt === "string" ? Date.parse(call.endedAt) : call.endedAt;
  if (typeof ended !== "number" || !Number.isFinite(ended) || now - ended > MOBILE_DEVICE_OFFER_MAX_AGE_MS) return undefined;
  const boot = detectSimulatorBoot(call);
  if (!boot) return undefined;
  return { kind: "booted", udid: boot.udid, sessionId: scope.sessionId, workspaceKey: scope.workspaceKey, bootedByApp: boot.bootedByApp };
}

/** Closing an iOS Simulator pane detaches it (row 1808); other tabs report nothing. */
export function reportDeviceScreenTabClosed(
  platform: Pick<IPlatformService, "simulatorLifecycle"> | null | undefined,
  tab: { type: string; platform?: string; deviceId?: string; ownerTaskId?: string | null },
  at: number = Date.now(),
): void {
  if (tab.type === "device-screen" && tab.platform === "ios" && tab.deviceId && tab.ownerTaskId) {
    reportSimulatorLifecycle(platform, { kind: "detached", udid: tab.deviceId, sessionId: tab.ownerTaskId, at });
  }
}

/** An archived or deleted session no longer needs the simulators it booted (row 1808). */
export function subscribeSimulatorArchiveReports(
  platform: Pick<IPlatformService, "simulatorLifecycle"> | null | undefined,
  workspaceKey: string,
  subscribe: (listener: (event: { taskId: string; workspaceKey: string }) => void) => () => void,
): () => void {
  return subscribe((event) => {
    if (event.workspaceKey === workspaceKey) reportSimulatorLifecycle(platform, { kind: "session-archived", sessionId: event.taskId });
  });
}
