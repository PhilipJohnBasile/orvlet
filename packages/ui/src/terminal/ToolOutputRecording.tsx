import { Button } from "@/components/ui/button.js";
import { terminalRecorder, useTerminalRecorderVersion } from "@/terminal/terminalRecorder.js";

/** Cards present controls; the window recorder and timeline own identity, capture and export. */
export function ToolOutputRecording({
  scope,
  toolId,
  command,
  output,
  running,
}: {
  scope: string;
  toolId: string;
  command: string;
  output: string;
  running: boolean;
}) {
  useTerminalRecorderVersion();
  const id = terminalRecorder.toolOutputId(scope, toolId);
  const recording = id !== null && terminalRecorder.startedAt(id) !== null;
  const stopped = id === null ? null : terminalRecorder.nextStopped("tool", id);
  if (!running || stopped || !terminalRecorder.hasToolScope(scope)) return null;
  return (
    <div className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid="tool-output-record"
        onClick={() => {
          if (recording && id) terminalRecorder.stop(id, "user");
          else terminalRecorder.startToolOutput({ scope, toolId, command, output });
        }}
      >
        {recording ? "Stop recording" : "Record output"}
      </Button>
      <span>Records displayed output. Output outside the preview is not captured.</span>
    </div>
  );
}
