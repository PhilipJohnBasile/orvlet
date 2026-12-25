// Composer next-prompt ghost projection for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only reshapes the current
// suggestion for the composer; no pane state is written.
import { useMemo } from "react";

export interface SessionPaneComposerNextPromptGhostInput {
  nextPromptSuggestion: { text: string; dismiss: () => void } | null;
  sessionId: string | null;
}

export function useSessionPaneComposerNextPromptGhost({
  nextPromptSuggestion,
  sessionId,
}: SessionPaneComposerNextPromptGhostInput) {
  const composerNextPromptGhost = useMemo(
    () =>
      nextPromptSuggestion && sessionId
        ? {
            text: nextPromptSuggestion.text,
            onAccept: nextPromptSuggestion.dismiss,
            onDismiss: nextPromptSuggestion.dismiss,
          }
        : null,
    [nextPromptSuggestion, sessionId],
  );
  return { composerNextPromptGhost };
}
