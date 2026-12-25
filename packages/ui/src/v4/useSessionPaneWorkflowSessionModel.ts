// Workflow session-model derivation for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only resolves the session's
// effective provider/model pair from its snapshot config; no pane state
// is written.
import { useMemo } from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { workflowSessionModelOf } from "@/components/workflow-timeline/workflowRunSettings.js";

export interface SessionPaneWorkflowSessionModelInput {
  sessionId: string | null;
  snapshot: Pick<ConversationSnapshot, "sessionId" | "config"> | null | undefined;
}

export function useSessionPaneWorkflowSessionModel({
  sessionId,
  snapshot,
}: SessionPaneWorkflowSessionModelInput) {
  const workflowSessionModel = useMemo(
    () => workflowSessionModelOf(snapshot?.sessionId === sessionId ? snapshot?.config : undefined),
    [sessionId, snapshot?.config, snapshot?.sessionId],
  );
  return { workflowSessionModel };
}
