// Composer-mode application for task loops (extracted from SessionPane.tsx,
// row 3494). The callback only forwards to the pane's apply-composer-mode
// ref, which is assigned further down once dispatchConfigCas exists.
import { useCallback } from "react";

export interface SessionPaneApplyComposerModeForLoopInput {
  applyComposerModeRef: { current: (() => Promise<void>) | null };
}

export function useSessionPaneApplyComposerModeForLoop({
  applyComposerModeRef,
}: SessionPaneApplyComposerModeForLoopInput) {
  const applyComposerModeForLoop = useCallback(async () => {
    await applyComposerModeRef.current?.();
  }, []);
  return { applyComposerModeForLoop };
}
