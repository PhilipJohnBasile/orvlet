// Status panel variant for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only resolves
// the variant override; no pane state is written.
import { resolveConversationStatusPanelVariant } from "@/v4/conversationLayout.js";

export interface StatusPanelVariantInput {
  variantOverride: Parameters<typeof resolveConversationStatusPanelVariant>[0]["variantOverride"];
}

export function resolveStatusPanelVariant({ variantOverride }: StatusPanelVariantInput) {
  const statusPanelVariant = resolveConversationStatusPanelVariant({
    variantOverride,
  });
  return { statusPanelVariant };
}
