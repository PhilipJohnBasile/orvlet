// Summary-panel variant override projection for SessionPane
// (extracted from SessionPane.tsx, row 3494). Pure: only picks
// between the external and pane-local override; no pane state
// is written.
import type { ChatViewSummaryPanelVariant } from "@/v4/legacyChatViewTypes.js";

export interface SummaryPanelVariantOverrideInput {
  onSummaryPanelVariantOverrideChange: ((variant: ChatViewSummaryPanelVariant | null) => void) | undefined;
  summaryPanelVariantOverride: ChatViewSummaryPanelVariant | null | undefined;
  paneLocalSummaryPanelVariantOverride: ChatViewSummaryPanelVariant | null;
}

export function resolveSummaryPanelVariantOverride({
  onSummaryPanelVariantOverrideChange,
  summaryPanelVariantOverride,
  paneLocalSummaryPanelVariantOverride,
}: SummaryPanelVariantOverrideInput) {
  const hasExternalSummaryPanelVariantControl = Boolean(onSummaryPanelVariantOverrideChange);
  const effectiveSummaryPanelVariantOverride = hasExternalSummaryPanelVariantControl
    ? (summaryPanelVariantOverride ?? null)
    : paneLocalSummaryPanelVariantOverride;
  return { effectiveSummaryPanelVariantOverride };
}
