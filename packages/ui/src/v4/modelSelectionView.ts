// Model-selection view projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only unwraps the
// ready state; no pane state is written.
import type { ModelSelectionState } from "@/hooks/useModelSelectionView.js";

export interface ModelSelectionViewInput {
  modelSelectionRead: { state: ModelSelectionState };
}

export function resolveModelSelectionView({ modelSelectionRead }: ModelSelectionViewInput) {
  const modelSelectionView =
    modelSelectionRead.state.status === "ready" ? modelSelectionRead.state.view : null;
  return { modelSelectionView };
}
