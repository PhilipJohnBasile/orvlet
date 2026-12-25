// Preset composer-text handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The handler only allocates a negative insert request id and
// places the preset text request; no other pane state is written.
import { useCallback } from "react";

export interface SessionPanePresetComposerTextInput {
  presetInsertIdRef: { current: number };
  setPresetInsertRequest: (request: { requestId: number; text: string } | null) => void;
}

export function useSessionPanePresetComposerText({
  presetInsertIdRef,
  setPresetInsertRequest,
}: SessionPanePresetComposerTextInput) {
  const setComposerTextFromPreset = useCallback((text: string) => {
    presetInsertIdRef.current -= 1;
    setPresetInsertRequest({ requestId: presetInsertIdRef.current, text });
  }, []);
  return { setComposerTextFromPreset };
}
