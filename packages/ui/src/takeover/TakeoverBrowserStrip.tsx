// The takeover strip above a browser view (specs/takeover-audit.md): one task's control state,
// Take control / Hand back and the recorded audit, with the export/replay controls. It is mounted
// in the side pane for both the agent's browser tab and the user's own browser tab of the task.
import { TakeoverPanel } from "@/takeover/TakeoverPanel.js";
import { useTakeoverPanel } from "@/takeover/useTakeoverPanel.js";

export function TakeoverBrowserStrip({
  workspaceKey,
  workspacePath,
  sessionId,
}: {
  workspaceKey: string;
  workspacePath: string;
  sessionId: string | undefined;
}): React.JSX.Element | null {
  const takeover = useTakeoverPanel({ workspaceKey, workspacePath, sessionId });
  if (!takeover) return null;
  return (
    <div
      className="max-h-56 shrink-0 overflow-auto border-b border-border/60 bg-surface/40 px-2.5 py-1.5"
      data-testid="browser-takeover-strip"
    >
      <TakeoverPanel
        owner={takeover.state?.owner ?? "agent"}
        {...(takeover.state?.pendingStep ? { pendingStep: takeover.state.pendingStep } : {})}
        audit={takeover.state?.audit ?? []}
        onTakeControl={takeover.takeControl}
        onHandBack={takeover.handBack}
        onSaveAudit={takeover.saveAudit}
        onReplayAudit={takeover.replayAudit}
        savedPath={takeover.savedPath}
        replay={takeover.replay}
      />
    </div>
  );
}
