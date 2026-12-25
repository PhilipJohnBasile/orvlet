// Workflow-run resume/amend handlers for SessionPane (extracted from SessionPane.tsx, row 3494).
// Each handler only forwards one workflow-run command through dispatchCommand;
// no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";
import type { WorkflowRunSettingsChange } from "@/components/workflow-timeline/workflowRunSettings.js";

export interface SessionPaneWorkflowRunHandlersInput {
  sessionId: string | null;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
  ) => Promise<CommandAck>;
}

export function useSessionPaneWorkflowRunHandlers({
  sessionId,
  dispatchCommand,
}: SessionPaneWorkflowRunHandlersInput) {
  const handleResumeWorkflowRun = useCallback(
    (workId: string, name?: string) => {
      if (!sessionId) return;
      void dispatchCommand(
        "resumeWorkflowRun",
        { workId, ...(name ? { name } : {}) },
        sessionId,
      ).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(
            `[v4-pane] resumeWorkflowRun being rejected: ${ack.status} ${ack.reasonCode ?? ""}`,
          );
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  // amendWorkflowRunSettings: run "configuration" of the card ACK to the
  // balloon — refusing to paint in the ball layer, not a line of the
  // console warn. The door and Resume the same.
  const handleAmendWorkflowRunSettings = useCallback(
    (workId: string, change: WorkflowRunSettingsChange): Promise<CommandAck> =>
      dispatchCommand("amendWorkflowRunSettings", { workId, ...change }, sessionId),
    [dispatchCommand, sessionId],
  );
  return {
    handleResumeWorkflowRun,
    handleAmendWorkflowRunSettings,
  };
}
