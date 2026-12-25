// Create-submission-from-composer callback for SessionPane
// (extracted from SessionPane.tsx, row 3494). The callback only
// freezes the composer intent into a submission config; no pane
// state is written.
import { useCallback } from "react";
import type { ModelSelectionView } from "@orvlet/services";
import type { SessionConfigState } from "@orvlet/shared/orvlet-protocol-v4";
import { createComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";

export interface SessionPaneCreateSubmissionFromComposerInput {
  draftConfigRef: { current: Partial<SessionConfigState> };
  modelSelectionView: ModelSelectionView | null;
  sessionId: string | null;
  draftExternalAgentChosen: boolean;
  snapshot: { config: { externalAgent?: unknown } } | null | undefined;
}

export function useSessionPaneCreateSubmissionFromComposer({
  draftConfigRef,
  modelSelectionView,
  sessionId,
  draftExternalAgentChosen,
  snapshot,
}: SessionPaneCreateSubmissionFromComposerInput) {
  const createSubmissionFromComposer = useCallback(
    () => createComposerSubmissionConfig(draftConfigRef.current, modelSelectionView, sessionId === null ? draftExternalAgentChosen : Boolean(snapshot?.config.externalAgent)),
    [draftConfigRef, modelSelectionView, sessionId, draftExternalAgentChosen, snapshot?.config.externalAgent],
  );
  return { createSubmissionFromComposer };
}
