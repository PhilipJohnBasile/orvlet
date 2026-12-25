// Composer-submission-ready projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). The memo only reports whether a
// submission can be built; no pane state is written.
import { useMemo } from "react";
import type { ModelSelection } from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";
import { createComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";

export interface SessionPaneComposerSubmissionReadyInput {
  sessionId: string | null;
  draftExternalAgentChosen: boolean;
  snapshot: { config: { externalAgent?: unknown } } | null | undefined;
  sessionAiChoosesOwnModel: boolean;
  draftConfig: { mode?: string; planEnabled?: boolean; modelSelection?: ModelSelection } | null | undefined;
  modelSelectionView: ModelSelectionView | null;
}

export function useSessionPaneComposerSubmissionReady({
  sessionId,
  draftExternalAgentChosen,
  snapshot,
  sessionAiChoosesOwnModel,
  draftConfig,
  modelSelectionView,
}: SessionPaneComposerSubmissionReadyInput) {
  const composerSubmissionReady = useMemo(
    () =>
      // An external agent needs no Orvlet model (specs/external-agents.md).
      (sessionId === null ? draftExternalAgentChosen : Boolean(snapshot?.config.externalAgent) || sessionAiChoosesOwnModel) ||
      createComposerSubmissionConfig(draftConfig, modelSelectionView) !== null,
    [
      draftConfig,
      draftExternalAgentChosen,
      modelSelectionView,
      sessionAiChoosesOwnModel,
      snapshot?.config.externalAgent,
      sessionId,
    ],
  );
  return { composerSubmissionReady };
}
