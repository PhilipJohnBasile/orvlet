import { useEffect } from "react";
import type { McpAppBridgeHost } from "./mcpAppBridge.js";
import { useMcpAppLiveInstances } from "./mcpAppLiveInstances.js";
import { mcpAppToolInputStore } from "./mcpAppToolInputStore.js";
import { initialToolResult } from "./mcpAppViewModel.js";

/**
 * What a mounted app view follows outside its own page (specs/mcp-apps.md): the streaming
 * arguments of its tool call (row 1960) and the user returning or closing its floating panel
 * (row 1961).
 */
export function useMcpAppLiveBindings(
  connection: { bridge: McpAppBridgeHost } | null,
  toolCallId: string | null,
  liveKey: string | undefined,
): void {
  useEffect(() => {
    if (!connection || !toolCallId) return;
    return mcpAppToolInputStore.subscribe(toolCallId, (partial) => connection.bridge.streamToolInput(partial));
  }, [connection, toolCallId]);

  // A view opened while its call was still running gets the final arguments and the result once
  // the call finishes (row 1960); a view opened after that already has them and ignores this.
  useEffect(() => {
    if (!connection || !toolCallId) return;
    return mcpAppToolInputStore.subscribeCompletion(toolCallId, (completion) =>
      connection.bridge.completeToolData({
        input: completion.input,
        result: initialToolResult(completion),
        ...(completion.toolFailed ? { cancelledReason: "The tool call failed" } : {}),
      }),
    );
  }, [connection, toolCallId]);

  const placement = useMcpAppLiveInstances().find((instance) => instance.key === liveKey)?.placement;
  useEffect(() => {
    if (connection && placement && placement !== "pip") connection.bridge.hostEndedPip();
  }, [connection, placement]);
}
