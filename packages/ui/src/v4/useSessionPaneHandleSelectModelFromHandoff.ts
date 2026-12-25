// Model-select-from-handoff handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only forwards the handoff
// selection to handleSelectModel with no source; no pane state is written.
import { useCallback } from "react";
import type { ModelSelectionSource } from "@/v4/composer/V4ComposerToolbar.js";

export interface SessionPaneHandleSelectModelFromHandoffInput {
  handleSelectModel: (
    modelProvider: string,
    model: string,
    sourceModel: ModelSelectionSource | null,
  ) => void;
}

export function useSessionPaneHandleSelectModelFromHandoff({
  handleSelectModel,
}: SessionPaneHandleSelectModelFromHandoffInput) {
  const handleSelectModelFromHandoff = useCallback(
    (modelProvider: string, model: string) => handleSelectModel(modelProvider, model, null),
    [handleSelectModel],
  );
  return { handleSelectModelFromHandoff };
}
