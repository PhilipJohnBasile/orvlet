// Session-AI projection for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only enriches the resolved
// session AI from the model-selection view; no pane state is
// written.
import { useMemo } from "react";
import type { ModelSelectionView } from "@orvlet/services";
import { resolveSessionAi, type SessionAi } from "@orvlet/shared/ai-participants";
import { enrichSessionAiFromModelView } from "@/lib/modelSelectionGroups.js";

export interface SessionPaneSessionAiInput {
  snapshot: {
    config: {
      ai?: SessionAi;
      externalAgent?: { id: string; title: string };
      modelSelection?: { providerId?: string; modelId?: string };
      provider?: string;
      model?: string;
    };
  } | null | undefined;
  modelSelectionView: ModelSelectionView | null | undefined;
}

export function useSessionPaneSessionAi({
  snapshot,
  modelSelectionView,
}: SessionPaneSessionAiInput) {
  const sessionAi = useMemo(
    () =>
      enrichSessionAiFromModelView(resolveSessionAi(snapshot?.config), modelSelectionView, {
        providerId: snapshot?.config.modelSelection?.providerId ?? snapshot?.config.provider,
        modelId: snapshot?.config.modelSelection?.modelId ?? snapshot?.config.model,
      }),
    [modelSelectionView, snapshot?.config],
  );
  return { sessionAi };
}
