// Thought-selection handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only forwards the chosen
// thought to the draft selector; no pane state is written.
import { useCallback } from "react";

export interface SessionPaneHandleSelectThoughtInput {
  handleDraftSelectThought: (thought: string) => void;
}

export function useSessionPaneHandleSelectThought({
  handleDraftSelectThought,
}: SessionPaneHandleSelectThoughtInput) {
  const handleSelectThought = useCallback(
    (thought: string, _modelContext: { provider: string; model: string }) => {
      handleDraftSelectThought(thought);
    },
    [handleDraftSelectThought],
  );
  return { handleSelectThought };
}
