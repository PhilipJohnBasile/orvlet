// Summary-panel variant change handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The handler only forwards a variant to the
// host override or the pane-local state; no other pane state is written.
import { useCallback } from "react";
import type { ChatViewSummaryPanelVariant } from "@/v4/legacyChatViewTypes.js";

export interface SessionPaneSummaryPanelVariantInput {
  onSummaryPanelVariantOverrideChange?: (variant: ChatViewSummaryPanelVariant | null) => void;
  setPaneLocalSummaryPanelVariantOverride: (variant: ChatViewSummaryPanelVariant | null) => void;
}

export function useSessionPaneSummaryPanelVariant({
  onSummaryPanelVariantOverrideChange,
  setPaneLocalSummaryPanelVariantOverride,
}: SessionPaneSummaryPanelVariantInput) {
  const handleSummaryPanelVariantChange = useCallback(
    (variant: ChatViewSummaryPanelVariant | null) => {
      if (onSummaryPanelVariantOverrideChange) {
        onSummaryPanelVariantOverrideChange(variant);
        return;
      }
      setPaneLocalSummaryPanelVariantOverride(variant);
    },
    [onSummaryPanelVariantOverrideChange],
  );
  return { handleSummaryPanelVariantChange };
}
