// Device screen offer (specs/device-tools.md "Offer"): a successful device tool call that booted,
// launched or installed on a device tells the window, which offers the device screen tab once.
import { useEffect } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { detectMobileDeviceOffer } from "@orvlet/shared/mobile-devices";
import { notifyDeviceScreenOffer } from "@/lib/deviceScreenBridge.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { setSimulatorAgentActivity } from "@/lib/simulatorAgentActivity.js";
import { reportSimulatorLifecycle, simulatorBootEventForToolCall } from "@/lib/simulatorLifecycleReporter.js";

function parseInputText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Tool calls already considered, across renders and tasks of this window. */
const seenToolCallIds = new Set<string>();
const MAX_SEEN = 2_000;

export function useDeviceScreenOffers(params: {
  rows: readonly ConversationRow[] | undefined;
  enabled: boolean;
  workspacePath: string;
  workspaceIdentity?: string;
  rootSessionId: string | null | undefined;
}): void {
  const { rows, enabled, workspacePath, workspaceIdentity, rootSessionId } = params;
  const platform = useOptionalPlatform();
  useEffect(() => {
    if (!enabled || !rootSessionId || !rows) return;
    const now = Date.now();
    setSimulatorAgentActivity(
      rootSessionId,
      rows.flatMap((row) => (row.kind === "toolCall" ? [{ toolName: row.toolName, status: row.status, input: row.input ?? parseInputText(row.inputText) }] : [])),
    );
    for (const row of rows) {
      if (row.kind !== "toolCall" || seenToolCallIds.has(row.toolCallId)) continue;
      const offer = detectMobileDeviceOffer(
        {
          toolName: row.toolName,
          status: row.status,
          input: row.input ?? parseInputText(row.inputText),
          outputText: row.output?.text,
          ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}),
        },
        now,
      );
      if (row.status === "success" || row.status === "error" || row.status === "cancelled") {
        if (seenToolCallIds.size >= MAX_SEEN) seenToolCallIds.clear();
        seenToolCallIds.add(row.toolCallId);
      }
      // Ownership (row 1808): the session that booted a simulator owns it.
      const input = row.input ?? parseInputText(row.inputText);
      const booted = simulatorBootEventForToolCall(
        { toolName: row.toolName, status: row.status, input, outputText: row.output?.text, ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}) },
        { sessionId: rootSessionId, workspaceKey: workspaceIdentity?.trim() || workspacePath },
        now,
      );
      if (booted) reportSimulatorLifecycle(platform, booted);
      if (!offer) continue;
      notifyDeviceScreenOffer({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        rootSessionId,
        device: { platform: offer.platform, id: offer.deviceId, name: offer.deviceName },
      });
    }
  }, [enabled, platform, rootSessionId, rows, workspaceIdentity, workspacePath]);
}
