/**
 * The terminal panel's workbench dialogs (specs/terminal-workbench.md): workflows, clips, the
 * overview, and the export sheet of a stopped recording.
 */
import { terminalRecorder, useTerminalRecorderVersion } from "@/terminal/terminalRecorder.js";
import { TerminalClipsDialog } from "@/terminal/TerminalClipsDialog.js";
import { TerminalOverviewDialog } from "@/terminal/TerminalOverviewDialog.js";
import { TerminalRecordingExportDialog } from "@/terminal/TerminalRecordingExportDialog.js";
import { TerminalWorkflowsDialog } from "@/terminal/TerminalWorkflowsDialog.js";
import { isLocalTerminalWorkspace } from "@/terminal/useTerminalWorkbench.js";

export type TerminalPanelDialog = "workflows" | "clips" | "overview" | null;

export function TerminalPanelDialogs({
  dialog,
  onClose,
  workspacePath,
  workspaceKey,
  activeSessionId,
}: {
  dialog: TerminalPanelDialog;
  onClose: () => void;
  workspacePath: string | undefined;
  workspaceKey: string;
  activeSessionId: string | null;
}) {
  useTerminalRecorderVersion();
  const stoppedRecording = terminalRecorder.nextStopped();
  const close = (open: boolean) => {
    if (!open) onClose();
  };
  return (
    <>
      {dialog === "workflows" ? (
        <TerminalWorkflowsDialog
          open
          onOpenChange={close}
          workspacePath={workspacePath ?? ""}
          workspaceKey={workspaceKey}
          isLocal={isLocalTerminalWorkspace(workspaceKey) && Boolean(workspacePath)}
          activeSessionId={activeSessionId}
        />
      ) : null}
      {dialog === "clips" ? (
        <TerminalClipsDialog open onOpenChange={close} destination={{ kind: "terminal", workspaceKey, activeSessionId }} />
      ) : null}
      {dialog === "overview" ? <TerminalOverviewDialog open onOpenChange={close} /> : null}
      {stoppedRecording ? <TerminalRecordingExportDialog key={stoppedRecording.id} stopped={stoppedRecording} /> : null}
    </>
  );
}
