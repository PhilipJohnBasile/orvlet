// Composer-draft-state-change handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only mirrors the composer
// draft state into the ref and the has-content flag.
import { useCallback } from "react";

export interface SessionPaneHandleComposerDraftStateChangeInput {
  composerDraftStateRef: { current: { hasContent: boolean; busy: boolean } };
  setComposerHasContent: (updater: (current: boolean) => boolean) => void;
}

export function useSessionPaneHandleComposerDraftStateChange({
  composerDraftStateRef,
  setComposerHasContent,
}: SessionPaneHandleComposerDraftStateChangeInput) {
  const handleComposerDraftStateChange = useCallback(
    (state: { hasContent: boolean; busy: boolean }) => {
      composerDraftStateRef.current = state;
      setComposerHasContent((current) =>
        current === state.hasContent ? current : state.hasContent,
      );
    },
    [],
  );
  return { handleComposerDraftStateChange };
}
