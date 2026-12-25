// Row 1960: a view opened while its MCP App tool call was still running gets the final arguments and
// the result when the call ends. The tool row may be unmounted by then (a turn collapses or regroups),
// so the session pane, which always sees the rows, relays the end of the call to the store.
import { useEffect, useRef } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { mcpAppToolInputStore } from "@/artifacts/mcpAppToolInputStore.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function useMcpAppToolCompletion(rows: readonly ConversationRow[] | undefined): void {
  const running = useRef(new Set<string>());
  useEffect(() => {
    for (const row of rows ?? []) {
      if (row.kind !== "toolCall") continue;
      const loose = row as unknown as { display?: unknown; output?: { text?: string; display?: unknown } };
      const display = isRecord(loose.output?.display) ? loose.output.display : loose.display;
      if (!isRecord(display) || display.kind !== "mcp_tool" || typeof display.appResourceUri !== "string") continue;
      if (row.status === "inputStreaming" || row.status === "pendingApproval" || row.status === "running") {
        running.current.add(row.toolCallId);
        continue;
      }
      // Only a call seen running can have a view waiting for its end.
      if (!running.current.delete(row.toolCallId)) continue;
      const text = loose.output?.text;
      mcpAppToolInputStore.complete(row.toolCallId, {
        input: isRecord(row.input) ? row.input : {},
        ...(typeof text === "string" ? { toolResultText: text.slice(0, 64 * 1024) } : {}),
        ...(typeof display.appStructuredContentJson === "string" ? { structuredContentJson: display.appStructuredContentJson } : {}),
        ...(row.status === "error" || row.status === "cancelled" ? { toolFailed: true } : {}),
      });
    }
  }, [rows]);
}
