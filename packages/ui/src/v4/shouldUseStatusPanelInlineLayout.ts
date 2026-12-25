// Status panel inline-layout flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only maps the draft
// state, panel content and variant; no pane state is written.
import { shouldUseConversationStatusPanelInlineLayout } from "@/v4/conversationLayout.js";

export interface ShouldUseStatusPanelInlineLayoutInput {
  isDraft: boolean;
  statusPanelModel: { hasContent: boolean };
  statusPanelVariant: Parameters<typeof shouldUseConversationStatusPanelInlineLayout>[0]["variant"];
}

export function resolveShouldUseStatusPanelInlineLayout({ isDraft, statusPanelModel, statusPanelVariant }: ShouldUseStatusPanelInlineLayoutInput) {
  const shouldUseStatusPanelInlineLayout =
    !isDraft &&
    shouldUseConversationStatusPanelInlineLayout({
      hasContent: statusPanelModel.hasContent,
      variant: statusPanelVariant,
    });
  return { shouldUseStatusPanelInlineLayout };
}
