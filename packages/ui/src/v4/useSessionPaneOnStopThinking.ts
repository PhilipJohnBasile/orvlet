// Stop-thinking action derivation for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only builds the Orvlet Engine
// stop-thinking action from the platform bridge and the session's model;
// no pane state is written.
import { useMemo } from "react";
import type { IPlatformService } from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/provider";
import { isOrvletEngineProvider, stopThinkingAction } from "@/v4/stopThinking.js";

export interface SessionPaneOnStopThinkingInput {
  platform: IPlatformService | null;
  sessionId: string | null;
  remoteSessionId?: string | null;
  modelSelectionView: Pick<ModelSelectionView, "providers"> | null;
  workflowSessionModel: { providerId?: string } | undefined;
}

export function useSessionPaneOnStopThinking({
  platform,
  sessionId,
  remoteSessionId,
  modelSelectionView,
  workflowSessionModel,
}: SessionPaneOnStopThinkingInput) {
  const onStopThinking = useMemo(
    () =>
      stopThinkingAction({
        endEngineReasoning: platform?.endEngineReasoning,
        sessionId,
        remote: Boolean(remoteSessionId),
        engineTask: isOrvletEngineProvider(
          modelSelectionView?.providers,
          workflowSessionModel?.providerId,
        ),
      }),
    [
      platform,
      sessionId,
      remoteSessionId,
      modelSelectionView?.providers,
      workflowSessionModel?.providerId,
    ],
  );
  return { onStopThinking };
}
