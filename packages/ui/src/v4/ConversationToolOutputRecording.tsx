import { useEffect, useMemo, useRef } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { maskSecretsForDisplay } from "@orvlet/shared/secret-display-mask";
import { readExecuteOutput } from "@/ToolCallBlocks/renderers/executeCommandText.js";
import { TerminalRecordingExportDialog } from "@/terminal/TerminalRecordingExportDialog.js";
import { terminalRecorder, useTerminalRecorderVersion } from "@/terminal/terminalRecorder.js";
import { toolCallRowToLegacyNode } from "@/v4/toolCallRowAdapter.js";

/** Stable conversation projection, outside regrouping, history collapse and row virtualization. */
export function ConversationToolOutputRecording({
  scope,
  rows,
}: {
  scope: string;
  rows: readonly ConversationRow[];
}) {
  const host = useRef(Symbol("tool-recording-presentation"));
  const version = useTerminalRecorderVersion();
  useEffect(() => {
    const token = host.current;
    terminalRecorder.acquireToolScope(scope, token);
    return () => terminalRecorder.releaseToolScope(scope, token);
  }, [scope]);
  const snapshots = useMemo(
    () =>
      rows.flatMap((row) => {
        if (row.kind !== "toolCall" || row.toolName !== "Bash") return [];
        const { toolCall } = toolCallRowToLegacyNode(row);
        const running = row.status === "running";
        const output = readExecuteOutput(toolCall, running, toolCall.error);
        return [
          {
            toolId: row.toolCallId,
            running,
            output: maskSecretsForDisplay(output.outputRawText).text,
          },
        ];
      }),
    [rows],
  );
  useEffect(() => {
    if (terminalRecorder.isToolScopePresenter(scope, host.current))
      terminalRecorder.reconcileToolOutput(scope, snapshots);
  }, [scope, snapshots, version]);
  const stopped = terminalRecorder.isToolScopePresenter(scope, host.current)
    ? terminalRecorder.nextStoppedTool(scope)
    : null;
  return stopped ? <TerminalRecordingExportDialog key={stopped.id} stopped={stopped} /> : null;
}
