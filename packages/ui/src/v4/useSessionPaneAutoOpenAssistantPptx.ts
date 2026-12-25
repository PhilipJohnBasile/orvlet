// Assistant-PPTX auto-open handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The handler only de-duplicates auto-open
// requests through the pane's key set and forwards them to the host prop;
// no pane state is written.
import { useCallback } from "react";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";

export interface SessionPaneAutoOpenAssistantPptxInput {
  onAutoOpenAssistantPptx?: (request: AssistantPreviewCardsAutoOpenRequest) => void;
  autoOpenedAssistantPptxKeysRef: { current: Set<string> };
}

export function useSessionPaneAutoOpenAssistantPptx({
  onAutoOpenAssistantPptx,
  autoOpenedAssistantPptxKeysRef,
}: SessionPaneAutoOpenAssistantPptxInput) {
  const handleAutoOpenAssistantPptx = useCallback(
    (request: AssistantPreviewCardsAutoOpenRequest) => {
      if (!onAutoOpenAssistantPptx || request.sources.length === 0) return;
      if (autoOpenedAssistantPptxKeysRef.current.has(request.key)) return;
      autoOpenedAssistantPptxKeysRef.current.add(request.key);
      onAutoOpenAssistantPptx(request);
    },
    [onAutoOpenAssistantPptx],
  );
  return { handleAutoOpenAssistantPptx };
}
